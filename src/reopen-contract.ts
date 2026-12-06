import { sha256 } from "./content-hash.js";
import { REVIEW_COMMENT_MARKER_PREFIX } from "./clawsweeper-policy.js";
import { closeReasonItemKindError } from "./clawsweeper-close-reasons.js";
import type { CloseReason, ItemKind } from "./clawsweeper-types.js";
import { reviewSourceRevisionLabels } from "./repair/exact-review-guard-labels.js";

export {
  publicReopenContractCounts,
  reopenContractCommentDelivery,
} from "./reopen-contract-public.js";

export const REOPEN_CONTRACT_VERSION = 1;
export const DURABLE_REVIEW_COMMENT_MAX_BYTES = 60 * 1024;
export const ACCEPTED_LARGE_REOPEN_LABEL = "size: accepted-large";

/** A version at the end of a sentence matches. `1.2.3.4` and `1.2.3+build` do not. */
export const VERSION_TOKEN =
  /(?<![A-Za-z0-9.])[vV]?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*))?(?:-(?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*)?(?=$|[^A-Za-z0-9.+-]|\.(?![0-9]))/;

export type ReopenPredicate =
  | { kind: "version_string" }
  | { kind: "reproduction_present" }
  | { kind: "cited_commit_sha"; sha: string }
  | { kind: "fix_challenge_present" }
  | { kind: "label_present"; label: "size: accepted-large" }
  | { kind: "real_behavior_proof_present" };

export type ReopenContract = {
  version: 1;
  repository: string;
  number: number;
  itemKind: "issue" | "pull_request";
  closeReason: CloseReason;
  mode: "satisfiable" | "unsatisfiable";
  predicates: readonly ReopenPredicate[];
  sourceRevision: string;
  headSha: string | null;
  attempts: 1;
  sealedAt: string;
};

export type ReopenSourceMaterial = {
  version: 2;
  title: string;
  body: string;
  locked: boolean;
  close_guard_labels: readonly string[];
};

const CLOSE_REASONS: readonly CloseReason[] = [
  "implemented_on_main",
  "mostly_implemented_on_main",
  "cannot_reproduce",
  "clawhub",
  "duplicate_or_superseded",
  "low_signal_unmergeable_pr",
  "oversized_pull_request",
  "stalled_unproven_pr",
  "abandoned_pr",
  "unconfirmed_product_direction",
  "unsponsored_feature_request",
  "author_pr_budget_exceeded",
  "stale_version_bug",
  "obsolete_fix_pr",
  "not_actionable_in_repo",
  "incoherent",
  "stale_insufficient_info",
  "none",
];

export function isCloseReason(value: string): value is CloseReason {
  return (CLOSE_REASONS as readonly string[]).includes(value);
}

function fixedShaToken(value: string | null | undefined): string | null {
  const sha = value?.trim().toLowerCase() ?? "";
  return /^[a-f0-9]{40}$/.test(sha) ? sha : null;
}

function canonicalValue(value: unknown): unknown {
  if (value === undefined) {
    throw new Error("reopen contract JSON rejects undefined");
  }
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new Error("reopen contract JSON rejects a non-finite number");
  }
  if (Array.isArray(value)) return value.map((entry) => canonicalValue(entry));
  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) sorted[key] = canonicalValue(source[key]);
    return sorted;
  }
  return value;
}

export function canonicalReopenContractJson(contract: ReopenContract): string {
  return JSON.stringify(canonicalValue(contract));
}

export function reopenContractDigest(contract: ReopenContract): string {
  return sha256(canonicalReopenContractJson(contract));
}

export function reopenSourceMaterialFromItem(item: {
  title?: unknown;
  body?: unknown;
  locked?: unknown;
  labels?: unknown;
}): ReopenSourceMaterial | null {
  if (typeof item.title !== "string") return null;
  const body = item.body == null ? "" : item.body;
  if (typeof body !== "string") return null;
  if (typeof item.locked !== "boolean") return null;
  if (!Array.isArray(item.labels)) return null;
  return {
    version: 2,
    title: item.title,
    body,
    locked: item.locked,
    close_guard_labels: reviewSourceRevisionLabels(item.labels, {
      preserveAutomationModeLabels: true,
    }),
  };
}

export function reopenContractSourceRevision(
  material: ReopenSourceMaterial,
  dropLabels: readonly string[] = [],
): string {
  const dropped = new Set(dropLabels.map((label) => label.toLowerCase()));
  const labels = material.close_guard_labels
    .map((label) => label.toLowerCase())
    .filter((label) => !dropped.has(label))
    .sort();
  return sha256(
    JSON.stringify({
      version: material.version,
      title: material.title,
      body: material.body,
      locked: material.locked,
      close_guard_labels: labels,
    }),
  );
}

function predicatesFor(
  closeReason: CloseReason,
  itemKind: ItemKind,
  fixedSha: string | null,
): { mode: "satisfiable" | "unsatisfiable"; predicates: ReopenPredicate[] } | null {
  switch (closeReason) {
    case "none":
      return null;
    case "stale_version_bug":
      return itemKind === "issue"
        ? {
            mode: "satisfiable",
            predicates: [{ kind: "version_string" }, { kind: "reproduction_present" }],
          }
        : null;
    case "incoherent":
      return itemKind === "issue"
        ? {
            mode: "satisfiable",
            predicates: [{ kind: "version_string" }, { kind: "reproduction_present" }],
          }
        : { mode: "unsatisfiable", predicates: [] };
    case "implemented_on_main":
    case "mostly_implemented_on_main":
      return fixedSha
        ? {
            mode: "satisfiable",
            predicates: [
              { kind: "cited_commit_sha", sha: fixedSha },
              { kind: "fix_challenge_present" },
            ],
          }
        : { mode: "unsatisfiable", predicates: [] };
    case "oversized_pull_request":
      return {
        mode: "satisfiable",
        predicates: [{ kind: "label_present", label: "size: accepted-large" }],
      };
    case "stalled_unproven_pr":
      return { mode: "satisfiable", predicates: [{ kind: "real_behavior_proof_present" }] };
    case "stale_insufficient_info":
    case "cannot_reproduce":
    case "duplicate_or_superseded":
    case "low_signal_unmergeable_pr":
    case "abandoned_pr":
    case "author_pr_budget_exceeded":
    case "obsolete_fix_pr":
    case "unsponsored_feature_request":
    case "unconfirmed_product_direction":
    case "clawhub":
    case "not_actionable_in_repo":
      return { mode: "unsatisfiable", predicates: [] };
  }
}

export function reopenContractForClose(input: {
  repository: string;
  number: number;
  itemKind: ItemKind;
  closeReason: CloseReason;
  fixedSha?: string | null | undefined;
  headSha?: string | null | undefined;
  sealedAt?: string | null | undefined;
  sourceMaterial: ReopenSourceMaterial | null;
}): ReopenContract | null {
  if (input.closeReason === "none") return null;
  if (closeReasonItemKindError(input.closeReason, input.itemKind)) return null;
  const fixedSha = fixedShaToken(input.fixedSha);
  const built = predicatesFor(input.closeReason, input.itemKind, fixedSha);
  if (!built) return null;
  const dropLabels = built.predicates
    .filter((predicate) => predicate.kind === "label_present")
    .map((predicate) => predicate.label);
  const sourceRevision = input.sourceMaterial
    ? reopenContractSourceRevision(input.sourceMaterial, dropLabels)
    : sha256("null");
  const rawHead = input.headSha ?? "";
  const headSha =
    input.itemKind === "pull_request" && /^[a-f0-9]{40}$/i.test(rawHead)
      ? rawHead.toLowerCase()
      : null;
  const sealedAt = input.sealedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(sealedAt))) return null;
  return {
    version: 1,
    repository: input.repository,
    number: input.number,
    itemKind: input.itemKind,
    closeReason: input.closeReason,
    mode: built.mode,
    predicates: built.predicates,
    sourceRevision,
    headSha,
    attempts: 1,
    sealedAt,
  };
}

export function versionTokenIn(text: string): string | null {
  const match = text.match(VERSION_TOKEN);
  return match?.[0] ?? null;
}

export function citedCommitIn(text: string, sha: string): boolean {
  const token = sha.toLowerCase();
  return new RegExp(`(?<![a-f0-9])${token}(?![a-f0-9])`, "i").test(text);
}

export type ReopenCommentEvaluation =
  | { outcome: "unsatisfiable" }
  | { outcome: "label_only" }
  | { outcome: "miss"; missing: string[] }
  | {
      outcome: "needs_model";
      predicates: Array<
        "reproduction_present" | "real_behavior_proof_present" | "fix_challenge_present"
      >;
    }
  | { outcome: "match"; review: boolean };

/** Comment-path evaluation. A label-only contract is not a miss. */
export function evaluateReopenContractReply(
  contract: ReopenContract,
  reply: string,
): ReopenCommentEvaluation {
  if (contract.mode === "unsatisfiable") return { outcome: "unsatisfiable" };
  const commentPredicates = contract.predicates.filter(
    (predicate) => predicate.kind !== "label_present",
  );
  if (commentPredicates.length === 0) return { outcome: "label_only" };
  const missing: string[] = [];
  const semantic: Array<
    "reproduction_present" | "real_behavior_proof_present" | "fix_challenge_present"
  > = [];
  for (const predicate of commentPredicates) {
    if (predicate.kind === "version_string") {
      if (!versionTokenIn(reply)) missing.push(predicate.kind);
      continue;
    }
    if (predicate.kind === "cited_commit_sha") {
      if (!citedCommitIn(reply, predicate.sha)) missing.push(predicate.kind);
      continue;
    }
    if (
      predicate.kind === "reproduction_present" ||
      predicate.kind === "real_behavior_proof_present" ||
      predicate.kind === "fix_challenge_present"
    ) {
      semantic.push(predicate.kind);
    }
  }
  if (missing.length > 0) return { outcome: "miss", missing };
  if (semantic.length > 0) return { outcome: "needs_model", predicates: semantic };
  const review = contract.predicates.some((predicate) => predicate.kind !== "cited_commit_sha");
  return { outcome: "match", review };
}

function factText(contract: ReopenContract): string {
  const cited = contract.predicates.find((predicate) => predicate.kind === "cited_commit_sha");
  if (cited?.kind === "cited_commit_sha") {
    return `the commit \`${cited.sha}\`, and an explanation of why that fix does not resolve the report`;
  }
  if (
    contract.predicates.some((predicate) => predicate.kind === "version_string") &&
    contract.predicates.some((predicate) => predicate.kind === "reproduction_present")
  ) {
    return "a version token such as `1.2.3`, `v1.2.3`, `2026.4.9`, `1.2.3-beta.1`, or `1.2.3-rc1`, and concrete steps that trigger the failure on a release you name. A leading `v` is optional. A period after the version still counts. A `+build` suffix does not. The review that follows decides whether that version is current.";
  }
  return contract.predicates
    .map((predicate) => {
      switch (predicate.kind) {
        case "version_string":
          return "a version";
        case "reproduction_present":
          return "concrete steps that trigger the failure";
        case "cited_commit_sha":
          return `the commit \`${predicate.sha}\``;
        case "fix_challenge_present":
          return "an explanation of why that fix does not resolve the report";
        case "real_behavior_proof_present":
          return "real-behavior proof (a live run, logs, or a validation transcript)";
        case "label_present":
          return `the label \`${predicate.label}\``;
      }
    })
    .join(", ");
}

function unsatisfiableSentence(reason: CloseReason): string {
  switch (reason) {
    case "abandoned_pr":
      return "If you pick the work back up, you can reopen this pull request on GitHub or open a fresh one. ClawSweeper will not reopen it from a reply.";
    case "author_pr_budget_exceeded":
      return "A person can reopen this pull request once the author is under budget or when real behavior proof is added. ClawSweeper will not reopen it from a comment.";
    case "stale_insufficient_info":
      return "Open a new issue with a current reproduction. A reply here will not reopen this one.";
    case "incoherent":
      return "A comment cannot supply a focused patch.";
    default:
      return "This close is not undone by a reply.";
  }
}

export function renderReopenContractParagraph(contract: ReopenContract): string {
  if (contract.mode === "unsatisfiable") {
    return `A reply here will not reopen this item. ${unsatisfiableSentence(contract.closeReason)}`;
  }
  if (contract.predicates.every((predicate) => predicate.kind === "label_present")) {
    return "A comment will not reopen this pull request. Applying `size: accepted-large` does not reopen it in this change. A person with access can reopen it on GitHub.";
  }
  const semantic = contract.predicates.some(
    (predicate) =>
      predicate.kind === "reproduction_present" ||
      predicate.kind === "real_behavior_proof_present" ||
      predicate.kind === "fix_challenge_present",
  );
  if (semantic) {
    return `A reply here does not reopen this item. The close asked for ${factText(contract)}. This change records that request and does not judge it.`;
  }
  const cited = contract.predicates.some((predicate) => predicate.kind === "cited_commit_sha");
  const base = `Reply once on this item. To reopen it, the reply has to include ${factText(contract)}. If a required fact is missing, this item stays closed and ClawSweeper will name that fact. A later reply is not checked. Editing that reply is not checked either.`;
  if (!cited) return base;
  return `${base} Reopening does not start a review. The item author, or someone with admin, maintain, or write on this repository, can comment \`@clawsweeper review\` to request one.`;
}

function reopenReplyIsBot(comment: ReopenThreadComment, bots: Set<string>): boolean {
  if (bots.has(comment.login.toLowerCase())) return true;
  return comment.authorType?.toLowerCase() === "bot";
}

export function reopenMissingFactSentence(missing: readonly string[]): string {
  const facts = missing.map((kind) => {
    if (kind === "version_string") return "a version such as 1.2.3";
    if (kind === "cited_commit_sha") return "the commit named in the close";
    if (kind === "fix_challenge_present")
      return "an explanation of why that fix does not resolve the report";
    if (kind === "reproduction_present") return "concrete steps that trigger the failure";
    if (kind === "real_behavior_proof_present")
      return "a live run, logs, or a validation transcript";
    return "the fact named in the close";
  });
  return `This item stays closed. The reply is missing ${facts.join(" and ")}.`;
}

export function reopenContractMarker(contract: ReopenContract): string {
  return `<!-- clawsweeper-reopen-contract v=1 item=${contract.number} sha256=${reopenContractDigest(contract)} -->`;
}

function trailingReviewTail(body: string, number: number): { prose: string; tail: string } | null {
  const identity = `${REVIEW_COMMENT_MARKER_PREFIX} item=${number} -->`;
  let rest = body.trimEnd();
  const comments: string[] = [];
  while (true) {
    const match = rest.match(/<!--(?:(?!-->)[\s\S])*-->$/);
    if (!match || match.index === undefined) break;
    comments.unshift(match[0]);
    rest = rest.slice(0, match.index).trimEnd();
  }
  if (comments.at(-1) !== identity) return null;
  return { prose: rest, tail: comments.join("\n") };
}

export function appendReopenContractComment(body: string, contract: ReopenContract): string | null {
  const addition = `${renderReopenContractParagraph(contract)}\n\n\`\`\`reopen_contract\n${canonicalReopenContractJson(contract)}\n\`\`\`\n\n${reopenContractMarker(contract)}`;
  const split = trailingReviewTail(body, contract.number);
  const sealed = split
    ? `${split.prose}\n\n${addition}\n\n${split.tail}\n`
    : `${body.trimEnd()}\n\n${addition}\n`;
  if (Buffer.byteLength(sealed) > DURABLE_REVIEW_COMMENT_MAX_BYTES) return null;
  return sealed;
}

const CONTRACT_MARKER = /<!-- clawsweeper-reopen-contract v=1 item=(\d+) sha256=([a-f0-9]{64}) -->/;

export type ReopenThreadComment = {
  id: number;
  body: string;
  login: string;
  createdAt: string;
  authorType?: string | null;
};

export type ReopenPlan =
  | { action: "ignore"; reason: string }
  | { action: "unsatisfiable" }
  | { action: "miss"; missing: string[] }
  | { action: "needs_model"; predicates: string[] }
  | { action: "reopen"; review: boolean };

export function contractFromSealedComment(body: string): ReopenContract | null {
  const marker = body.match(CONTRACT_MARKER);
  const fence = body.match(/```reopen_contract\n([\s\S]*?)\n```/);
  if (!marker || !fence) return null;
  let parsed: ReopenContract;
  try {
    parsed = JSON.parse(fence[1] ?? "") as ReopenContract;
  } catch {
    return null;
  }
  if (!parsed || parsed.version !== 1 || String(parsed.number) !== marker[1]) return null;
  if (!Number.isFinite(Date.parse(parsed.sealedAt))) return null;
  if (reopenContractDigest(parsed) !== marker[2]) return null;
  return parsed;
}

/** Read the sealed bot comment and decide what a later human reply should do. */
export function planReopenFromComments(input: {
  comments: readonly ReopenThreadComment[];
  replyId: number;
  botLogins: readonly string[];
  state: string;
  merged?: boolean;
  locked?: boolean;
}): ReopenPlan {
  if (input.locked) return { action: "ignore", reason: "locked" };
  if (input.merged) return { action: "ignore", reason: "merged" };
  if (input.state !== "closed") return { action: "ignore", reason: "not_closed" };
  const bots = new Set(input.botLogins.map((login) => login.toLowerCase()));
  const sealed = input.comments.find((comment) => {
    if (!bots.has(comment.login.toLowerCase())) return false;
    return contractFromSealedComment(comment.body) !== null;
  });
  if (!sealed) return { action: "ignore", reason: "no_contract" };
  const contract = contractFromSealedComment(sealed.body);
  if (!contract) return { action: "ignore", reason: "no_contract" };
  const reply = input.comments.find((comment) => comment.id === input.replyId);
  if (!reply) return { action: "ignore", reason: "reply_missing" };
  if (reopenReplyIsBot(reply, bots)) return { action: "ignore", reason: "bot_reply" };
  const boundary = Date.parse(contract.sealedAt);
  if (!Number.isFinite(boundary)) return { action: "ignore", reason: "bad_seal" };
  if (Date.parse(reply.createdAt) <= boundary) {
    return { action: "ignore", reason: "reply_before_contract" };
  }
  const firstHuman = input.comments
    .filter(
      (comment) => !reopenReplyIsBot(comment, bots) && Date.parse(comment.createdAt) > boundary,
    )
    .sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) || left.id - right.id,
    )[0];
  if (!firstHuman || firstHuman.id !== reply.id) return { action: "ignore", reason: "later_reply" };
  const evaluation = evaluateReopenContractReply(contract, reply.body);
  if (evaluation.outcome === "unsatisfiable") return { action: "unsatisfiable" };
  if (evaluation.outcome === "label_only") return { action: "ignore", reason: "label_only" };
  if (evaluation.outcome === "miss") return { action: "miss", missing: evaluation.missing };
  if (evaluation.outcome === "needs_model") {
    return { action: "needs_model", predicates: [...evaluation.predicates] };
  }
  return { action: "reopen", review: evaluation.review };
}
