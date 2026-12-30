import type { Decision, NextStepAssessment } from "./clawsweeper-types.js";

export function nextStepAssessments(value: Decision["nextStep"]): NextStepAssessment[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

export function assignMaintainerProof(value: unknown, handedOff: boolean): unknown {
  const steps = (Array.isArray(value) ? value : [value]).flatMap((step) =>
    step?.kind !== "maintainer_proof" ? [step] : handedOff ? [] : [{ ...step, kind: "maintainer" }],
  );
  if (Array.isArray(value))
    return value.length && !steps.length ? { kind: "none", text: "" } : steps;
  return steps.length ? steps[0] : { kind: "none", text: "" };
}

export function parseNextStep(
  value: unknown,
  path = "nextStep",
  format: "legacy" | "combined" = "combined",
): NextStepAssessment | NextStepAssessment[] {
  if (format === "combined" && Array.isArray(value)) {
    if (value.length === 0) throw new Error(`${path} must not be an empty list`);
    return value.map((entry, index) => {
      const step = parseNextStepAssessment(entry, `${path}[${index}]`, format);
      if (step.kind === "none") throw new Error(`${path}[${index}].kind must not be none`);
      return step;
    });
  }
  return parseNextStepAssessment(value, path, format);
}

function parseNextStepAssessment(
  value: unknown,
  path: string,
  format: "legacy" | "combined",
): NextStepAssessment {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} must be an object`);
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => key !== "kind" && key !== "text")) {
    throw new Error(`${path} has unexpected keys`);
  }
  if (
    record.kind !== "none" &&
    record.kind !== "required" &&
    record.kind !== "maintainer" &&
    (format === "legacy" || record.kind !== "author_hold")
  ) {
    throw new Error(
      `${path}.kind must be none, required, ${format === "legacy" ? "or maintainer" : "maintainer, or author_hold"}`,
    );
  }
  if (typeof record.text !== "string") throw new Error(`${path}.text must be a string`);
  if (record.kind === "none" && record.text !== "") {
    throw new Error(`${path}.text must be empty for none`);
  }
  const text = record.text.trim();
  if (record.kind !== "none" && !text) {
    throw new Error(`${path}.text must not be empty for ${record.kind}`);
  }
  return { kind: record.kind, text };
}
