// Synthetic end-to-end replay. Every operational movement is caused by an explicit event, not animation time.
export const places = [
  ["intake", "Intake Beach", -7.05, 1.75, "Signals coalesce into one item; queued is not running."],
  [
    "setup",
    "Rigging shed",
    -4.65,
    -2.05,
    "A review lease was admitted; the checkout and evidence are prepared.",
  ],
  [
    "review",
    "Review court",
    -3.78,
    0.68,
    "A read-only review checks policy and proof. The verdict is still a proposal.",
  ],
  [
    "publish",
    "Publication Dock",
    7.7,
    0.4,
    "An independent publisher delivers the finished report. A delivery retry is not a fresh review.",
  ],
  [
    "hold",
    "Hammock Cove",
    -7.0,
    -1.15,
    "Held and parked work is not active repair. A reason, not a guess, belongs in the inspector.",
  ],
  [
    "advice",
    "Maintainer board",
    0.45,
    -2.45,
    "Advisory labels and proof categories suggest where a human can help. Nothing is assigned or merged.",
  ],
  [
    "gate",
    "Guarded Apply",
    3.76,
    2.77,
    "A proposal must pass a fresh target-state and policy check. This is a side path, never an automatic merge.",
  ],
  [
    "return",
    "Returned folios",
    5.35,
    3.83,
    "Failed or cancelled describes an execution, not a bad issue or a damaged crab.",
  ],
  [
    "rest",
    "Departure shore",
    -3.34,
    4.43,
    "Recently confirmed outcomes rest here; only a witnessed tide can clear them.",
  ],
];
export const byPlace = Object.fromEntries(places.map((p) => [p[0], p]));
const crew = [
  ["reef#184", "PR", "Lantern reflections flicker on resize", 0, "intake", "Waiting for a slot"],
  [
    "shoal#184",
    "Issue",
    "Shoreline contrast on small screens",
    2,
    "review",
    "Checking current main",
  ],
  [
    "reef#271",
    "Issue",
    "Reopened report needs fresh evidence",
    3,
    "hold",
    "Held pending a new review",
  ],
  [
    "reef#272",
    "PR",
    "Source revision changed during review",
    0,
    "hold",
    "Held pending a new review",
  ],
  ["reef#273", "Issue", "Reviewer requested another pass", 2, "hold", "Held pending a new review"],
  [
    "reef#274",
    "PR",
    "Updated body supplies the missing proof",
    0,
    "hold",
    "Held pending a new review",
  ],
  [
    "reef#275",
    "Issue",
    "New evidence arrived after a prior verdict",
    0,
    "hold",
    "Held pending a new review",
  ],
  [
    "reef#310",
    "Issue",
    "Need a maintainer to choose the behavior",
    1,
    "hold",
    "Human decision needed",
  ],
  [
    "reef#407",
    "Issue",
    "Already implemented on current main",
    0,
    "review",
    "Verifying an implemented-on-main candidate",
  ],
  [
    "reef#408",
    "PR",
    "Close proposal awaiting a current recheck",
    3,
    "review",
    "Checking proposal evidence",
  ],
  ["reef#512", "Issue", "A review attempt stopped", 0, "review", "Review attempt in progress"],
  ["reef#513", "PR", "Review cancelled upstream", 1, "setup", "Review admitted"],
  [
    "reef#620",
    "Issue",
    "Small reproduced issue with a clear fix",
    2,
    "advice",
    "Human can pick up the fix",
  ],
  ["reef#621", "PR", "PR needs real-behavior proof", 3, "advice", "Author can supply proof"],
  [
    "reef#622",
    "Issue",
    "An open PR already addresses this issue",
    1,
    "advice",
    "Review the existing work",
  ],
  [
    "reef#623",
    "Issue",
    "A policy choice blocks implementation",
    0,
    "advice",
    "Maintainer decision requested",
  ],
  ["reef#711", "Issue", "Source evidence under examination", 1, "review", "Review in progress"],
  ["reef#712", "PR", "Revision currently under review", 2, "review", "Review in progress"],
  ["reef#713", "Issue", "Waiting for initial review", 3, "intake", "Waiting for a slot"],
  [
    "reef#714",
    "PR",
    "Another item is already published",
    0,
    "rest",
    "Published; item remains open",
  ],
];
export const beats = [
  [
    "00",
    "The whole Bay",
    "One island, nine places",
    "Ready, reviewing, posting, held and returned work have different homes. Pick a landmark or follow the light.",
    "all",
    5,
    "overview",
  ],
  [
    "01",
    "Find my crab",
    "Two reports, one number",
    "The finder asks which #184 you meant. Choose reef#184: the lighthouse finds the existing crab without starting another review.",
    "intake",
    6,
    "find",
  ],
  [
    "02",
    "Intake & preparation",
    "Three signals, one ticket",
    "A scheduled scan and GitHub events refer to the same PR. One slot is leased and one worker prepares its evidence.",
    "setup",
    5,
    "admit",
  ],
  [
    "03",
    "Review & proof",
    "Inspect the work, not the author",
    "The review desk checks the current revision and proof. It proposes keeping this PR open; it cannot merge or close it.",
    "review",
    5,
    "check",
  ],
  [
    "04",
    "Deliver the verdict",
    "A finished review can still be waiting",
    "The sealed report reaches the publisher. Delivery backs off. It keeps the report and releases the review slot.",
    "publish",
    5,
    "delivery",
  ],
  [
    "05",
    "Confirm publication",
    "Posted is not closed",
    "The independent delivery succeeds. The PR stays open; its confirmed review moves to the recent-outcome shore.",
    "publish",
    5,
    "posted",
  ],
  [
    "06",
    "Hammock Express",
    "A new review takes the hammock",
    "Fresh evidence admits a new execution for #273. The hammock stretches, launches and lands with the paperwork.",
    "hold",
    5,
    "hammock",
  ],
  [
    "07",
    "Burrow & wrong exit",
    "A pair of eyes, then the right tunnel",
    "Two separately admitted re-reviews take the burrows. One surfaces briefly at the wrong rock. Neither is a delivery retry.",
    "review",
    6,
    "burrow",
  ],
  [
    "08",
    "Hermit-shell taxi",
    "One passenger, one job",
    "The fresh review of #274 boards a shell taxi. The helper brings it to review; the helper never appears in the counts.",
    "review",
    5,
    "taxi",
  ],
  [
    "09",
    "Lost-property chute",
    "Where the paper goes, the crab follows",
    "A new execution brings #275 back. Its folio drops into the chute; the worker and paper reappear together.",
    "review",
    5,
    "chute",
  ],
  [
    "10",
    "Waiting & the captain",
    "A hold is not a repair job",
    "The reason for #310 is a human decision. The waiting cast plays in the sand while the captain checks a broom bristle.",
    "hold",
    5,
    "wait",
  ],
  [
    "11",
    "Human handoff",
    "Pick useful work from the board",
    "Choose a small fix, a PR missing proof, an issue with an existing PR, or a policy question. The board offers a next step, never an automatic repair.",
    "advice",
    7,
    "board",
  ],
  [
    "12",
    "Guarded apply",
    "One proposal passes the gate",
    "A distinct issue, #407, is verified on current main. The fresh recheck agrees, so the allowed close can proceed. The captain escorts the paper.",
    "gate",
    6,
    "accept",
  ],
  [
    "13",
    "A rejected close",
    "The review finishes. The gate does not open.",
    "The current re-review cannot support closing #408. Publication records a policy veto. The request can finish without claiming a posted comment or a close.",
    "gate",
    5,
    "decline",
  ],
  [
    "14",
    "Returned folios",
    "The run stopped; the crab is fine",
    "One review exhausts retries; another is cancelled. The return desk records two different outcomes. Neither says the GitHub item failed.",
    "return",
    5,
    "returned",
  ],
  [
    "15",
    "The terminal tide",
    "Only witnessed outcomes sail",
    "A new terminal-tide event names the departing records. The crew waterproofs its papers and boards the floats. Held #310 stays dry.",
    "rest",
    6,
    "tide",
  ],
  [
    "16",
    "Observer limits",
    "A missed observation is not an empty beach",
    "Coverage becomes partial; then the feed is unavailable. No crab is declared finished because it vanished from a sample.",
    "all",
    5,
    "weather",
  ],
  [
    "17",
    "Read the actual fleet",
    "What the real observer can show",
    "Open the log for recorded queue and publication readings, sampled GitHub references, apply outcomes, proof triage and coverage. The complete journeys above were rehearsal data.",
    "all",
    6,
    "recorded",
  ],
];
beats.push(
  [
    "18",
    "Capacity & sampling",
    "When the intake beach fills",
    "Compare quiet and surge rehearsal snapshots. The rope line opens to use the overflow sand; totals can grow beyond the limited number of drawn crabs.",
    "all",
    6,
    "load",
  ],
  [
    "19",
    "Explore for yourself",
    "One island. Follow any thread.",
    "Find an item, read why it is waiting, inspect a verdict, or choose a human next step. The Bay observes the work; it never starts it.",
    "all",
    4,
    "end",
  ],
);
export const starts = [];
export let total = 0;
for (let b of beats) {
  starts.push(total);
  total += Number(b[5]);
}
const E = (n, dt, id, to, status, extra = {}) => ({ t: starts[n] + dt, id, to, status, ...extra });
export const events = [
  E(1, 1, "reef#184", "intake", "Located in the sample", { tag: "selected", noMove: true }),
  E(2, 0.1, "reef#184", "intake", "Duplicate signals coalesced", { noMove: true }),
  E(2, 1, "reef#184", "setup", "Lease acquired; preparing evidence"),
  E(3, 0.15, "reef#184", "review", "Checking revision and proof"),
  E(4, 0.1, "reef#184", "publish", "Review complete; delivery queued"),
  E(4, 2.35, "reef#184", "publish", "Publication retry scheduled", {
    tag: "backoff",
    noMove: true,
  }),
  E(5, 1, "reef#184", "rest", "Review posted; PR stays open", { tag: "keep", result: "open" }),
  E(6, 0.1, "reef#273", "review", "Fresh review execution admitted", { journey: "hammock" }),
  E(7, 0.1, "reef#271", "review", "Fresh review execution admitted", { journey: "tunnel" }),
  E(7, 0.3, "reef#272", "review", "Fresh review execution admitted", { journey: "detour" }),
  E(8, 0.1, "reef#274", "review", "New review after proof changed", { journey: "taxi" }),
  E(9, 0.1, "reef#275", "review", "New review after new evidence", { journey: "chute" }),
  E(11, 0.8, "reef#620", "advice", "Current-main repro; clear small fix", { noMove: true }),
  E(12, 0.1, "reef#407", "gate", "Close proposed; checking current target"),
  E(12, 3.45, "reef#407", "rest", "Allowed close applied to unchanged issue", {
    tag: "closed",
    result: "closed",
  }),
  E(13, 0.1, "reef#408", "gate", "Close proposed; live evidence rechecked"),
  E(13, 2.3, "reef#408", "publish", "Close rejected; record policy veto, no eligible retry", {
    tag: "withheld",
  }),
  E(13, 4.1, "reef#408", "rest", "Request finished after policy veto; no post or close claimed", {
    tag: "veto",
    result: "open",
  }),
  E(14, 0.2, "reef#512", "return", "Retries exhausted", { tag: "failed" }),
  E(14, 1.1, "reef#513", "return", "Cancelled; papers returned", { tag: "cancelled" }),
  ...["reef#184", "reef#714", "reef#407", "reef#408", "reef#512", "reef#513"].map((id, i) =>
    E(15, 0.15 + i * 0.1, id, "washed", "Explicit terminal departure", { journey: "tide" }),
  ),
];
export function stageAt(t) {
  let j = 0;
  while (j < starts.length - 1 && starts[j + 1] <= t) j++;
  return j;
}
export function snapshot(t, load = "normal") {
  let items = crew.map(([id, type, title, variant, area, status], order) => ({
    id,
    type,
    title,
    variant,
    area,
    status,
    order,
    prev: area,
    move: -100,
    journey: "",
    tag: "",
    result: "open",
    history: [{ t: 0, area, status }],
  }));
  if (load === "quiet")
    items = items.filter((x) =>
      ["reef#184", "reef#310", "reef#407", "reef#408", "reef#512", "reef#513"].includes(x.id),
    );
  if (load === "surge")
    for (let i = 0; i < 48; i++)
      items.push({
        id: "reef#" + (800 + i),
        type: i % 3 ? "Issue" : "PR",
        title: "Additional intake reference " + (i + 1),
        variant: i % 4,
        area: "intake",
        prev: "intake",
        status: "Waiting for review",
        order: 20 + i,
        move: -100,
        journey: "",
        tag: "",
        result: "open",
        history: [{ t: 0, area: "intake", status: "Waiting for review" }],
      });
  let map = new Map(items.map((a) => [a.id, a]));
  for (let e of events) {
    if (e.t > t) continue;
    let a = map.get(e.id);
    if (!a) continue;
    if (!e.noMove) {
      a.prev = a.area;
      a.area = e.to;
      a.move = e.t;
      a.journey = e.journey || "walk";
    }
    a.status = e.status;
    a.tag = e.tag || "";
    a.result = e.result || a.result;
    a.history.push({ t: e.t, area: e.to, status: e.status });
  }
  let counts = Object.fromEntries(places.map((p) => [p[0], 0]));
  for (let a of items) if (a.area !== "washed") counts[a.area]++;
  return { items, counts, map };
}
export const jobs = [
  [
    "Ready for a human fix",
    "reef#620",
    "Small issue reproduced on current main. Check the linked work before starting a fix.",
    "ready-candidates",
    'is:issue is:open label:"clawsweeper:queueable-fix" -label:"clawsweeper:no-new-fix-pr"',
  ],
  [
    "Supply missing proof",
    "reef#621",
    "A PR needs a real-behavior demonstration. More mock-only checks may not settle it.",
    "needs-proof",
    'is:pr is:open label:"needs-live-proof"',
  ],
  [
    "Review existing work",
    "reef#622",
    "There is already a linked PR. Help review it rather than writing another fix.",
    "already-has-pr",
    'is:issue is:open label:"clawsweeper:linked-pr-open"',
  ],
  [
    "A maintainer must decide",
    "reef#623",
    "The product or policy choice belongs to a human. Read the question and alternatives.",
    "needs-maintainer-review",
    'is:issue is:open label:"clawsweeper:needs-maintainer-review"',
  ],
];
