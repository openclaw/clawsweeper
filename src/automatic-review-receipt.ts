export const REVIEW_PROGRESS_START = "<!-- clawsweeper-review-progress:start -->";
export const REVIEW_PROGRESS_END = "<!-- clawsweeper-review-progress:end -->";
export const AUTOMATIC_PR_RECEIPT = "🦞👀\nPull request received.";

export function refreshLegacyReceiptIntro(body: string) {
  return body.replace(
    /^(<!-- clawsweeper-pr-ack:(?:opened|ready_for_review) item=\d+ -->\n)🦞👀\nClawSweeper picked this up\.\n\nPull request (?:received|review queued)\. I will update this pull request when review starts\.(?=\n|$)/,
    `$1${AUTOMATIC_PR_RECEIPT}`,
  );
}

export function automaticReviewStartSection(runUrl: string) {
  return [
    REVIEW_PROGRESS_START,
    "### ClawSweeper review started",
    "",
    "This attempt replaced any previous blocked status for this revision.",
    ...(runUrl ? ["", `[View this run’s status](${runUrl}).`] : []),
    REVIEW_PROGRESS_END,
  ].join("\n");
}

export function automaticReviewCompleteSection(runUrl: string) {
  return [
    REVIEW_PROGRESS_START,
    "### ClawSweeper review complete",
    "",
    "ClawSweeper finished reviewing this revision.",
    ...(runUrl ? ["", `[View the workflow run](${runUrl}).`] : []),
    REVIEW_PROGRESS_END,
  ].join("\n");
}
