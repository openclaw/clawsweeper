export const REVIEW_PROGRESS_START = "<!-- clawsweeper-review-progress:start -->";
export const REVIEW_PROGRESS_END = "<!-- clawsweeper-review-progress:end -->";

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
