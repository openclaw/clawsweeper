import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { Buffer } from "node:buffer";
import { isDeepStrictEqual } from "node:util";
import { redactCodexCredentials } from "./codex-env.js";
import { asRecord, requireRecord } from "./value-coerce.js";
import {
  decisionOutputError,
  decisionRepairPrompt,
  type DecisionRepairOptions,
} from "./review-decision-repair.js";

export interface FailedTurnDiagnostic {
  message: string;
  codexErrorInfo?: "modelNotFound";
}

export type LocalDecisionThreadResult =
  | { unsupported: true }
  | { text: string }
  | { failedTurnDiagnostic: FailedTurnDiagnostic };

async function* messages(
  child: ChildProcessWithoutNullStreams,
  maxBytes: number,
): AsyncGenerator<Record<string, unknown>, void> {
  let chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      size += part.length;
      if (size > maxBytes) throw new Error("Codex app-server response exceeded the message limit.");
      chunks.push(part);
      if (newline < 0) break;
      const line = Buffer.concat(chunks, size).toString("utf8");
      size = 0;
      chunks = [];
      yield requireRecord(JSON.parse(line), "Codex app-server message");
      start = newline + 1;
    }
  }
  throw new Error("Codex app-server closed before completing the review.");
}

type DecisionThreadOptions = {
  child: ChildProcessWithoutNullStreams;
  decision: DecisionRepairOptions;
  settings: NonNullable<DecisionRepairOptions["privateThread"]>;
  model?: string | undefined;
  resultBytes: number;
  readPrompt: () => Promise<string>;
  onRepair: (error: string) => void;
};

export async function runLocalDecisionThread(
  options: DecisionThreadOptions,
): Promise<LocalDecisionThreadResult> {
  const { child, resultBytes } = options;
  // JSON string escaping can expand a bounded final answer sixfold. Bound each
  // frame independently so a long sequence of small tool events remains streamable.
  const stream = messages(child, Math.max(8 * 1024 * 1024, 6 * resultBytes + 65536));
  try {
    return await readDecision(options, stream);
  } finally {
    // Codex can emit notifications after the terminal turn. Release the parser
    // and discard them so stdout closes under the worker's existing deadline.
    await stream.return(undefined);
    child.stdout.resume();
  }
}

async function readDecision(
  options: DecisionThreadOptions,
  stream: ReturnType<typeof messages>,
): Promise<LocalDecisionThreadResult> {
  const { child, decision, settings, resultBytes } = options;
  let id = 0;
  const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
  type Message = Record<string, unknown>;
  const next = async (): Promise<Message> => {
    for (;;) {
      const value = (await stream.next()).value;
      if (!value) throw new Error("Codex app-server did not return a decision.");
      if (value.method && value.id !== undefined) {
        // Match noninteractive exec. MCP elicitation is cancelled; interactive
        // approval and tool-input requests cannot be satisfied by this reviewer.
        send(
          value.method === "mcpServer/elicitation/request"
            ? { id: value.id, result: { action: "cancel", content: null, _meta: null } }
            : {
                id: value.id,
                error: {
                  code: -32602,
                  message: "Interactive requests are unavailable in local review.",
                },
              },
        );
      } else return value;
    }
  };
  const request = async (
    method: string,
    params: unknown,
    notification?: (message: Message) => void,
  ) => {
    const requestId = ++id;
    send({ method, id: requestId, params });
    for (;;) {
      const reply = await next();
      if (reply.id === undefined) {
        notification?.(reply);
        continue;
      }
      if (reply.id !== requestId) throw new Error("Unexpected Codex app-server response id.");
      if (reply.error) {
        const code = asRecord(reply.error).code;
        if (method === "thread/start" && code === -32601) return undefined;
        throw new Error(
          `Codex app-server rejected ${method}${typeof code === "number" ? ` (RPC ${code})` : ""}. Check the selected launcher's app-server support and policy.`,
        );
      }
      return requireRecord(reply.result, "Codex app-server result");
    }
  };
  const init = await request("initialize", {
    clientInfo: { name: "clawsweeper", version: "1" },
    capabilities: { experimentalApi: true },
  });
  send({ method: "initialized", params: {} });
  if (
    typeof init?.codexHome !== "string" ||
    realpathSync.native(init.codexHome) !== realpathSync.native(process.env.CODEX_HOME!)
  ) {
    throw new Error("Codex app-server did not use the private review profile.");
  }
  const cwd = process.cwd();
  const roots = [cwd, settings.proofScratchDir];
  const selected = await request("thread/start", {
    cwd,
    runtimeWorkspaceRoots: roots,
    approvalPolicy: "never",
    sandbox: "read-only",
    model: options.model,
    ephemeral: true,
    threadSource: "user",
  });
  const thread = asRecord(selected?.thread);
  if (
    selected &&
    (typeof thread.id !== "string" ||
      !thread.id ||
      thread.ephemeral !== true ||
      selected.cwd !== cwd ||
      selected.approvalPolicy !== "never" ||
      asRecord(selected.sandbox).type !== "readOnly" ||
      (Object.hasOwn(selected, "runtimeWorkspaceRoots") &&
        !isDeepStrictEqual(selected.runtimeWorkspaceRoots, roots)))
  ) {
    throw new Error(
      "Codex app-server did not establish the required ephemeral read-only review thread.",
    );
  }
  // Older stock servers can start a thread but cannot report the effective roots.
  // At this point no turn has been submitted and the prompt is still unread.
  if (!selected || !Object.hasOwn(selected, "runtimeWorkspaceRoots")) {
    if (settings.required)
      throw new Error(
        "The selected launcher does not support the required app-server decision thread and workspace roots. Omit --codex-decision-transport to use its exec interface.",
      );
    return { unsupported: true };
  }
  const schema: unknown = JSON.parse(readFileSync(settings.schemaPath, "utf8"));
  let prompt = await options.readPrompt();
  let decisionRepairError: string | undefined;
  for (;;) {
    let turnId: string | undefined;
    let text: string | undefined;
    let terminal: Message | undefined;
    const observe = (message: Message) => {
      const params = asRecord(message.params);
      if (params.threadId !== thread.id) return;
      const item = asRecord(params.item);
      const turn = asRecord(params.turn);
      if (
        message.method === "item/completed" &&
        item.type === "agentMessage" &&
        (item.phase == null || item.phase === "final_answer" || item.phase === "finalAnswer")
      ) {
        if (typeof item.text !== "string" || Buffer.byteLength(item.text) > resultBytes)
          throw new Error("Codex final decision exceeded its output limit.");
        if (typeof params.turnId !== "string" || (turnId && params.turnId !== turnId))
          throw new Error("Unexpected Codex decision turn.");
        turnId = params.turnId;
        text = item.text;
      } else if (message.method === "turn/completed") {
        if (typeof turn.id !== "string" || (turnId && turn.id !== turnId))
          throw new Error("Unexpected Codex terminal turn.");
        turnId = turn.id;
        terminal = turn;
      }
    };
    const started = await request(
      "turn/start",
      {
        threadId: thread.id,
        turnTrigger: "exec",
        input: [{ type: "text", text: prompt, text_elements: [] }],
        outputSchema: schema,
      },
      observe,
    );
    const expected = asRecord(started?.turn).id;
    if (typeof expected !== "string" || !expected || (turnId && expected !== turnId))
      throw new Error("Codex app-server returned an invalid turn identity.");
    turnId = expected;
    while (!terminal) observe(await next());
    if (terminal.status !== "completed" || text === undefined) {
      const { message: reason, codexErrorInfo } = asRecord(terminal.error);
      if (typeof reason !== "string")
        throw new Error("Codex review did not return a completed decision.");
      const diagnostic = redactCodexCredentials(reason).slice(0, 4096);
      if (terminal.status === "failed") {
        return {
          failedTurnDiagnostic: {
            message: diagnostic,
            ...(codexErrorInfo === "modelNotFound" ? { codexErrorInfo } : {}),
          },
        };
      }
      throw new Error(`Codex review failed: ${diagnostic}`);
    }
    const error = decisionOutputError(text, decision.item);
    if (!error || decisionRepairError !== undefined) return { text };
    decisionRepairError = error;
    options.onRepair(error);
    prompt = decisionRepairPrompt(error);
  }
}
