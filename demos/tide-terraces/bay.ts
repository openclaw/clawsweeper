import { createStage } from "./stage.ts";
import { presenter } from "./present.ts";
import { snapshot, beats, starts, total, stageAt, places, byPlace, jobs } from "./voyage.ts";
const $ = (x) => document.getElementById(x),
  el = (q, txt = "", cls = "") => {
    let n = document.createElement(q);
    n.textContent = txt;
    n.className = cls;
    return n;
  },
  clock = (t) => Math.floor(t / 60) + ":" + String(Math.floor(t % 60)).padStart(2, "0"),
  D = window.D;
let st = {
    orbit: { angle: 0, zoom: 1 },
    act: "",
    time: 0,
    ambient: 0,
    selected: "",
    labels: true,
    focus: "follow",
    load: "normal",
    weather: "fresh",
    record: false,
    recindex: 3,
    mobile: innerWidth < 700,
    panel: "",
  },
  scene,
  vis,
  capturing = false,
  playing = false,
  paused = matchMedia("(prefers-reduced-motion: reduce)").matches,
  lastTick = 0,
  lastDraw = 0,
  storedFocus = null,
  ev = null,
  lastBeat = -1;
function rec() {
  return st.record || stageAt(st.time) === 17;
}
function txt(id, v) {
  $(id).textContent = String(v);
}
function btn(parent, title, fn) {
  let b = el("button", title);
  b.onclick = fn;
  parent.append(b);
  return b;
}
function p(parent, s, c = "") {
  parent.append(el("p", s, c));
}
function link(parent, title, url) {
  let a = el("a", title);
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  parent.append(a);
}
function metric(parent, name, val) {
  let v = el("div", "", "metric");
  v.append(el("small", name), el("b", val ?? "Unknown"));
  parent.append(v);
}
function loadAtCursor() {
  return stageAt(st.time) === 18 ? (st.time - starts[18] < 2 ? "quiet" : "surge") : st.load;
}
function observe() {
  return snapshot(st.time, loadAtCursor());
}
function upd() {
  txt("fleet", rec() ? "Back to the Bay" : "Recorded fleet");
  $("fleet").setAttribute("aria-pressed", String(rec()));
  txt("ambient", paused ? "Resume motion" : "Pause motion");
  $("label").setAttribute("aria-pressed", st.labels);
  $("wide").setAttribute("aria-pressed", st.focus === "all");
  let j = stageAt(st.time),
    b = beats[j],
    real = rec(),
    w = real ? D.watch[st.recindex] : null;
  txt(
    "where",
    real
      ? "Recorded fleet · " + w.at.slice(11, 19) + " UTC"
      : "Rehearsal " + String(j + 1).padStart(2, "0") + " / " + beats.length + " · " + b[1],
  );
  txt(
    "headline",
    real
      ? "What the public observer actually knows"
      : health() === "stale"
        ? "Last reading expired"
        : health() === "unavailable"
          ? "Observation unavailable"
          : b[2],
  );
  txt(
    "description",
    real
      ? "The crews show occupied slots, not named issues. Open Harbor log for sampled references and separately timestamped fleet measurements."
      : st.weather !== "fresh"
        ? "The observation is " +
          st.weather +
          ". No identity transition or departure can be inferred."
        : b[3],
  );
  $("chapter").value = j;
  $("range").value = st.time;
  txt("stamp", clock(st.time) + " / " + clock(total));
  txt("play", playing ? "Ⅱ Pause" : "▶ Watch the whole shift");
  $("label").setAttribute("aria-pressed", st.labels);
  $("wide").setAttribute("aria-pressed", st.focus === "all");
}
function frame(cinema = false) {
  const wide = String(st.focus === "all");
  if ($("wide").getAttribute("aria-pressed") !== wide) $("wide").setAttribute("aria-pressed", wide);
  if (!scene) return;
  let effective = {
    ...st,
    record: rec(),
    load: loadAtCursor(),
    weather: rec() ? "fresh" : health(),
  };
  ev = scene.frame(effective, (e) => vis.draw(effective, e, cinema));
}
function jump(j) {
  st.orbit = { angle: 0, zoom: 1 };
  j = Math.max(0, Math.min(beats.length - 1, j));
  st.act = "";
  st.time = starts[j] + 0.02;
  st.ambient = st.time;
  st.focus = "follow";
  st.record = false;
  st.selected = "";
  st.weather = "fresh";
  st.load = "normal";
  playing = false;
  lastBeat = j;
  close();
  upd();
  frame();
}
function setPlaying(v) {
  lastDraw = performance.now();
  playing = v;
  if (v) {
    st.act = "";
    st.record = false;
    st.weather = "fresh";
    st.load = "normal";
    st.focus = "follow";
    st.selected = "";
    paused = false;
    if (st.time >= total - 0.1) jump(0);
    playing = true;
    close();
  }
  upd();
  frame();
}
function open(k, title, sub) {
  playing = false;
  st.panel = k;
  if (!$("drawer").contains(document.activeElement)) {
    storedFocus = document.activeElement === document.body ? $("finder") : document.activeElement;
  }
  txt("panelk", sub);
  txt("paneltitle", title);
  $("pane").replaceChildren();
  $("drawer").classList.remove("left");
  $("drawer").classList.add("open");
  $("close").focus({ preventScroll: true });
  upd();
  return $("pane");
}
function close() {
  const restore = $("drawer").contains(document.activeElement);
  lastDraw = performance.now();
  st.panel = "";
  $("drawer").classList.remove("open");
  if (restore && storedFocus?.isConnected) storedFocus.focus({ preventScroll: true });
  storedFocus = null;
}
function health() {
  if (st.weather !== "fresh") return st.weather;
  let j = stageAt(st.time);
  return j === 16 ? (st.time - starts[j] < 2.7 ? "partial" : "unavailable") : "fresh";
}
function finder(q = "", go = false) {
  let body = open("finder", "Where’s my crab?", "Lighthouse · read-only");
  let f = el("form"),
    input = el("input");
  input.placeholder = rec() ? "repo#number or #number" : "Try #184, reef#310 or reef#620";
  input.setAttribute("aria-label", "Find a crab");
  input.value = q;
  let div = el("div");
  div.setAttribute("aria-live", "polite");
  f.append(input);
  let b = el("button", "Find");
  f.append(b);
  body.append(f, div);
  f.onsubmit = (e) => {
    e.preventDefault();
    search(input.value);
  };
  function search(v) {
    div.replaceChildren();
    st.selected = "";
    frame();
    let s = v.trim().toLowerCase(),
      m = s.match(/^(?:([a-z0-9/.\-]+)?#)?(\d+)$/i);
    if (!m) {
      p(div, "Use an item number or qualified repository#number.");
      return;
    }
    if (!rec() && ["stale", "unavailable"].includes(health())) {
      p(
        div,
        health() === "stale"
          ? "Expired observation. No current locator."
          : "Observation unavailable. This is not an empty harbor.",
        "status",
      );
      return;
    }
    let rows = rec()
      ? D.refs.map((a) => ({ id: a.repository + "#" + a.item_number, src: a }))
      : observe().items;
    let matches = rows.filter(
      (x) =>
        x.id.toLowerCase().endsWith("#" + m[2]) &&
        (!m[1] || x.id.toLowerCase().split("#")[0] === m[1]),
    );
    if (!matches.length) {
      p(
        div,
        "Not in this bounded sample. It does not mean the issue is closed or the work has finished.",
        "status",
      );
      return;
    }
    if (matches.length > 1) {
      p(div, "Which repository?", "status");
      for (let a of matches)
        btn(div, a.id, () => {
          input.value = a.id;
          input.focus();
          search(a.id);
        });
      return;
    }
    let a = matches[0];
    if (rec()) {
      p(div, "Recorded public reference · " + a.id, "status");
      p(
        div,
        "Observed stage: " +
          a.src.stage +
          " · " +
          a.src.source +
          ". Sample observed " +
          D.refTime +
          ". The aggregate crew view cannot identify this individual crab.",
      );
      link(
        div,
        "Open canonical GitHub item ↗",
        "https://github.com/" + a.src.repository + "/issues/" + a.src.item_number,
      );
      return;
    }
    let appeared = ev?.rendered.includes(a.id) && a.area !== "washed";
    if (!appeared && a.area === "washed") {
      p(
        div,
        "Previously observed, now outside the recent cast. The fixture has an explicit terminal-departure event.",
      );
    } else if (!scene) {
      p(div, "Observed location · " + byPlace[a.area][1], "status");
    } else if (!appeared) {
      p(div, "Sampled, not drawn. The bounded cast does not include this worker.", "status");
    } else {
      st.selected = a.id;
      frame();
      $("drawer").classList.toggle("left", ev.picks.find((x) => x.id === a.id)?.p[0] > 0.58);
      p(div, "Located · " + byPlace[a.area]?.[1], "status");
    }
    item(div, a);
    if (appeared)
      btn(div, "Keep highlighted on the island", () => {
        close();
        frame();
      });
  }
  if (go) search(q);
  else {
    p(
      div,
      rec()
        ? "The public sample contains " +
            D.refs.length +
            " bounded references; no general per-item lookup is performed."
        : "#184 demonstrates ambiguity; #620 is sampled but initially not drawn. Selection never admits work.",
    );
    input.focus();
  }
  return body;
}
function item(parent, a) {
  parent.append(el("h3", a.id + " · " + a.type));
  p(parent, a.title);
  p(parent, a.status, "status");
  const entered = a.history.at(-1);
  if (["intake", "setup", "review", "publish", "hold"].includes(a.area)) {
    const clockName =
      a.area === "hold"
        ? "Held"
        : a.tag === "backoff"
          ? "Retry wait"
          : a.area === "intake"
            ? "Queue"
            : "Current stage";
    p(parent, clockName + " · " + clock(Math.max(0, st.time - entered.t)));
  }
  p(
    parent,
    "GitHub item: " +
      a.result +
      ". " +
      (a.tag === "veto" ? "No posted comment or close claimed." : ""),
  );
  let l = el("ol", "", "timeline");
  for (let e of a.history) {
    l.append(el("li", clock(e.t) + " · " + e.status));
  }
  parent.append(l);
}
function map(place = null) {
  let body = open("map", place ? byPlace[place][1] : "Around the Bay", "Island map · nine places");
  let snap = observe();
  if (place) {
    st.focus = place;
    frame();
    p(body, byPlace[place][4]);
    if (rec()) {
      p(
        body,
        "In recorded mode only the review and publication working crews are shown. The other landmarks are places, not inferred work.",
      );
      return;
    }
    if (health() === "stale") {
      p(
        body,
        "Expired observation. Last observed count: " +
          snap.counts[place] +
          ". No current positions are available.",
        "status",
      );
      btn(body, "Back to island map", () => map());
      return;
    }
    p(
      body,
      health() === "unavailable"
        ? "Current count unknown."
        : (health() === "partial" ? "Observed lower bound: " : "Current fixture count: ") +
            snap.counts[place],
    );
    if (health() === "unavailable") return;
    for (let a of snap.items.filter((a) => a.area === place).slice(0, 12))
      btn(body, a.id, () => finder(a.id, true));
    if (place === "advice") btn(body, "Open maintainer board", board);
    btn(body, "Back to island map", () => map());
    return;
  }
  for (let a of places) {
    let d = el("div", "", "item");
    body.append(d);
    btn(d, a[1], () => map(a[0]));
    p(d, a[4]);
  }
  btn(body, "Restore full-shore view", () => {
    st.focus = "all";
    close();
    frame();
  });
}
const acts = [
  ["sand", "Sand game", "A claw erases a move; the work is still parked."],
  ["feelers", "Feeler stretch", "The shrimp stretches; the neighbor ducks."],
  ["tidy", "Hermit’s belongings", "The hermit rearranges the items beside its shell."],
  ["shadow", "Shadow clock", "Pebbles measure a shadow, not queue time."],
  ["bristles", "Bristle inspection", "The captain looks down the broom handle."],
  ["brush", "Tiny finishing brush", "A very small tool for a very small job."],
  ["break", "Interrupted chair break", "The captain settles into the blue chair, then gets up."],
  ["step", "Step over the folio", "A passenger lifts a leg while the captain retrieves the paper."],
  [
    "paper",
    "Forgotten document",
    "The dropped folio and READY pennant are an escort gag, not a second job.",
  ],
];
function shoreLife() {
  let body = open("life", "Life between reviews", "Ambient repertoire · cosmetic only");
  p(body, "These vignettes run in the same cove. The extra residents never count as work.");
  for (let [key, note, why] of acts)
    btn(body, note, () => {
      jump(key === "step" ? 12 : 10);
      st.act = key;
      st.ambient = 0;
      st.focus = ["sand", "feelers", "tidy", "shadow"].includes(key)
        ? "hold"
        : key === "step"
          ? "gate"
          : "captain";
      st.time = starts[key === "step" ? 12 : 10] + 2;
      paused = false;
      upd();
      frame();
      txt("where", "Shore life / cosmetic rehearsal");
      txt("headline", note);
      txt("description", why);
      txt("hint", "Choose another Shore life vignette, or resume the whole shift.");
    });
}
$("life").onclick = shoreLife;
function board() {
  let body = open("board", "The maintainer board", "Human handoff · not a repair queue");
  st.focus = "advice";
  frame();
  p(
    body,
    "Pick a next action, not a new automation. The examples below are rehearsal records. The counts beside them are from the separately recorded public triage views.",
  );
  jobs.forEach(([name, id, reason, key, query], i) => {
    let d = el("div", "", "choice");
    body.append(d);
    d.append(el("h3", name));
    p(d, reason);
    let source = i === 1 ? D.proof : D.triage;
    p(
      d,
      (source?.counts?.[key] ?? "Unknown") +
        " observed · " +
        (source.generated_at?.slice(11, 19) ?? "unavailable") +
        " UTC" +
        (source?.complete === false ? " · incomplete" : ""),
      "status",
    );
    btn(d, "Example " + id, () => {
      if (rec() || health() !== "fresh" || !observe().map.has(id)) jump(11);
      finder(id, true);
    });
    if (i === 1) {
      link(d, "See proof triage ↗", "https://clawsweeper.openclaw.ai/pr-proof-triage");
    } else {
      link(
        d,
        "Search GitHub ↗",
        "https://github.com/issues?q=" + encodeURIComponent("org:openclaw " + query),
      );
    }
  });
}
function signals() {
  let body = open("signals", "Harbor log", "Evidence · rehearsal controls");
  p(
    body,
    "The whole-shift replay is a designed example. The captured fleet view below is real, timestamped, aggregate-first, and offline.",
  );
  let bar = el("div", "", "row");
  body.append(bar);
  btn(bar, "Rehearsal", () => {
    if (rec()) jump(0);
    st.record = false;
    signals();
    frame();
  });
  btn(bar, "Recorded fleet", () => {
    st.act = "";
    st.record = true;
    st.focus = "all";
    st.weather = "fresh";
    st.selected = "";
    upd();
    signals();
    frame();
  });
  if (!rec()) {
    let cond = el("select");
    cond.setAttribute("aria-label", "Harbor load");
    for (let k of ["normal", "quiet", "surge"]) cond.add(new Option(k, k));
    cond.value = loadAtCursor();
    cond.disabled = stageAt(st.time) === 18 || health() === "stale" || health() === "unavailable";
    cond.onchange = () => {
      st.load = cond.value;
      st.selected = "";
      frame();
      signals();
      $("pane").querySelector('[aria-label="Harbor load"]').focus();
    };
    let avail = el("select");
    avail.setAttribute("aria-label", "Observation quality");
    for (let k of ["fresh", "partial", "stale", "unavailable"]) avail.add(new Option(k, k));
    avail.value = health();
    avail.disabled = stageAt(st.time) === 16;
    avail.onchange = () => {
      st.weather = avail.value;
      st.selected = "";
      upd();
      frame();
      signals();
      $("pane").querySelector('[aria-label="Observation quality"]').focus();
    };
    body.append(el("h3", "Test the observer"), cond, avail);
    if (stageAt(st.time) === 18 || avail.disabled)
      p(
        body,
        "This chapter sets the disabled control during playback. Pick another chapter to adjust it.",
      );
    let a = observe();
    p(
      body,
      (health() === "partial"
        ? "Population at least "
        : health() === "stale"
          ? "Last observed population (expired) "
          : "Population ") +
        (health() === "unavailable"
          ? "unknown"
          : Object.values(a.counts).reduce((s, n) => s + n, 0)) +
        " · bounded visible cast " +
        (ev?.visible ?? 0) +
        ". Held is not failed; unknown is not zero.",
    );
  }
  if (!rec() && ["fresh", "partial"].includes(health())) {
    const filter = el("select");
    filter.setAttribute("aria-label", "Filter examples by place");
    filter.add(new Option("All observed places", ""));
    for (const a of places) filter.add(new Option(a[1], a[0]));
    const list = el("div");
    const details = el("details");
    details.append(el("summary", "Inspect sample and clocks"), filter, list);
    body.append(details);
    function renderRows() {
      list.replaceChildren();
      for (const a of observe().items.filter(
        (a) => a.area !== "washed" && (!filter.value || a.area === filter.value),
      )) {
        const d = el("div", "", "item");
        btn(d, a.id, () => finder(a.id, true));
        p(d, a.status + " · " + clock(Math.max(0, st.time - a.history.at(-1).t)));
        list.append(d);
      }
    }
    filter.onchange = renderRows;
    renderRows();
  }
  let row = el("div", "", "row");
  body.append(el("h3", "Recorded queue watch"), row);
  D.watch.forEach((x, i) => {
    let b = btn(row, x.at.slice(11, 19), () => {
      st.recindex = i;
      st.act = "";
      st.record = true;
      st.focus = "all";
      st.selected = "";
      st.weather = "fresh";
      upd();
      frame();
      signals();
    });
    b.setAttribute("aria-pressed", rec() && st.recindex === i);
  });
  let o = D.watch[st.recindex],
    g = el("div", "", "grid");
  body.append(g);
  metric(g, "Review active / capacity", o.review.active + " / " + o.review.capacity);
  metric(g, "Publication active / capacity", o.publication.active + " / " + o.publication.capacity);
  metric(g, "Review backoff", o.review.backoff);
  metric(g, "Publication backoff", o.publication.backoff);
  metric(g, "Review parked", o.review.parked);
  metric(g, "Publication parked", o.publication.parked);
  metric(g, "Oldest pending review", clock(o.review.oldest_pending_age_seconds));
  metric(g, "Oldest pending post", clock(o.publication.oldest_pending_age_seconds));
  p(body, "Reading " + o.at + ". These counts do not reveal any particular item’s journey.");
  let d = el("details");
  body.append(d);
  d.append(el("summary", "Review / publication trend"));
  let chart = el("div");
  d.append(chart);
  for (let v of D.watch) {
    let t = el(
      "p",
      v.at.slice(11, 19) +
        "  ·  " +
        v.review.active +
        " review / " +
        v.publication.active +
        " publish",
    );
    let line = el("span");
    line.style.cssText =
      "display:block;height:4px;background:#9acabd;width:" +
      Math.max(3, v.review.active * 11) +
      "%";
    t.append(line);
    chart.append(t);
  }
  body.append(el("h3", "Apply, proof & coverage"));
  p(
    body,
    "Apply, " +
      (D.apply.range ?? "unavailable") +
      ": " +
      (D.apply.totals?.closed ?? "unknown") +
      " closed; " +
      (D.apply.totals?.superseded ?? "unknown") +
      " superseded. As of " +
      D.apply.generated_at +
      ".",
  );
  p(
    body,
    "Coverage: " +
      (D.coverage.coverage_status ?? "unknown") +
      " · census " +
      (D.coverage.census_status ?? "unknown") +
      ". No percentage is inferred.",
  );
  p(
    body,
    "Review-observability health: " +
      (D.review.health ?? "unknown") +
      " (" +
      D.review.range +
      "). Publication outcomes are events, not a count of unique items.",
  );
  if (D.pub.direct)
    p(
      body,
      "Direct publication outcomes, " +
        D.pub.window +
        ": " +
        Object.entries(D.pub.direct)
          .filter(([k, v]) => typeof v === "number")
          .map(([k, v]) => k + " " + v)
          .join(" · "),
    );
  let dl = el("details");
  body.append(dl);
  dl.append(el("summary", "Recorded public reference sample (" + D.refs.length + ")"));
  for (let a of D.refs) {
    let d = el("div", "", "item");
    dl.append(d);
    link(
      d,
      a.repository + "#" + a.item_number + " ↗",
      "https://github.com/" + a.repository + "/issues/" + a.item_number,
    );
    p(d, a.stage + " · " + a.source);
  }
  p(
    body,
    "Sample observed " +
      D.refTime +
      ". Broader activity completeness: " +
      String(D.activityComplete) +
      ". Times across panels are not assumed simultaneous.",
  );
  link(
    body,
    "Current public observer contract ↗",
    "https://github.com/openclaw/clawsweeper/blob/" + D.contract + "/docs/public-api.md",
  );
}
$("finder").onclick = () => finder();
$("board").onclick = board;
$("guide").onclick = () => map();
$("signals").onclick = signals;
$("close").onclick = () => {
  close();
  frame();
};
$("wide").onclick = () => {
  st.orbit = { angle: 0, zoom: 1 };
  st.focus = st.focus === "all" ? "follow" : "all";
  close();
  upd();
  frame();
};
$("label").onclick = () => {
  st.labels = !st.labels;
  upd();
  frame();
};
$("next").onclick = () => jump(stageAt(st.time) + 1);
$("prev").onclick = () => jump(stageAt(st.time) - 1);
$("play").onclick = () => setPlaying(!playing);
$("range").max = total - 0.002;
$("range").oninput = (e) => {
  playing = false;
  st.act = "";
  st.time = +e.target.value;
  st.load = "normal";
  st.weather = "fresh";
  st.ambient = st.time;
  st.record = false;
  st.focus = "follow";
  st.selected = "";
  close();
  upd();
  frame();
};
beats.forEach((b, i) =>
  $("chapter").add(new Option(String(i + 1).padStart(2, "0") + " · " + b[1], String(i))),
);
$("chapter").onchange = (e) => jump(+e.target.value);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    close();
    frame();
  }
  if (e.key === "/" && !["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName)) {
    e.preventDefault();
    finder();
  }
});
$("hud").onclick = (e) => {
  if (rotated || !scene) return;
  let b = $("hud").getBoundingClientRect(),
    x = (e.clientX - b.left) / b.width,
    y = (e.clientY - b.top) / b.height;
  let h = vis?.hits.find(
    (a) => x * 1200 >= a.x && x * 1200 <= a.x + a.w && y * 675 >= a.y && y * 675 <= a.y + a.h,
  );
  if (h) {
    map(h.id);
    return;
  }
  if (!ev || rec()) return;
  let pick = ev.picks
    .map((o) => [o.id, Math.hypot((x - o.p[0]) * 1.65, y - o.p[1])])
    .sort((a, b) => a[1] - b[1])[0];
  if (pick && pick[1] < 0.071) finder(pick[0], true);
};
$("fleet").onclick = () => {
  if (rec()) {
    jump(0);
    return;
  }
  jump(17);
  st.focus = "all";
  upd();
  frame();
};
$("ambient").onclick = () => {
  paused = !paused;
  if (paused) {
    playing = false;
  }
  lastDraw = performance.now();
  upd();
};
let drag = null,
  rotated = false;
const hud = $("hud");
hud.onpointerdown = (e) => {
  rotated = false;
  drag = { x: e.clientX, y: e.clientY, angle: st.orbit.angle };
  hud.setPointerCapture(e.pointerId);
};
hud.onpointermove = (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.x;
  if (Math.abs(dx) < 6 && !rotated) return;
  rotated = true;
  st.focus = "all";
  st.orbit.angle = Math.max(-0.86, Math.min(0.86, drag.angle - dx * 0.005));
  frame();
};
hud.onlostpointercapture = () => (drag = null);
hud.ondblclick = () => {
  close();
  st.focus = "all";
  st.orbit = { angle: 0, zoom: 1 };
  frame();
};
hud.onwheel = (e) => {
  if (!e.ctrlKey && Math.abs(e.deltaY)) {
    e.preventDefault();
    st.focus = "all";
    st.orbit.zoom = Math.min(1.7, Math.max(0.86, st.orbit.zoom * Math.exp(-e.deltaY * 0.001)));
    frame();
  }
};
function resize() {
  if (!scene) return;
  const box = $("world").getBoundingClientRect();
  let w = capturing ? 1120 : Math.min(1450, Math.max(420, Math.round(box.width))),
    h = capturing ? 630 : Math.max(225, Math.round((w * box.height) / Math.max(1, box.width)));
  scene.resize(w, h);
  $("hud").width = w;
  $("hud").height = h;
  st.mobile = !capturing && innerWidth < 700;
  frame();
}
function raf(t) {
  let delta = lastTick ? Math.min((t - lastTick) / 1000, 0.1) : 0;
  lastTick = t;
  if (!capturing && !document.hidden && scene && (playing || !paused) && t - lastDraw > 32) {
    if (playing) {
      st.time = Math.min(total - 0.001, st.time + (t - lastDraw) / 1000);
      if (st.time >= total - 0.002) playing = false;
      upd();
    }
    if (!paused) st.ambient += Math.min(0.12, (t - lastDraw) / 1000);
    frame();
    lastDraw = t;
  }
  requestAnimationFrame(raf);
}
document.addEventListener("visibilitychange", () => {
  lastTick = lastDraw = performance.now();
  if (document.hidden) {
    playing = false;
    upd();
  }
});
window.ready = (async () => {
  try {
    scene = await createStage($("world"), window.A);
    vis = presenter($("world"), $("hud"), D);
    resize();
    byReady();
    new ResizeObserver(() => {
      if (!capturing) resize();
    }).observe($("world"));
  } catch (e) {
    scene?.dispose();
    scene = null;
    console.error(e);
    txt(
      "loading",
      "WebGL 2 unavailable. Explore the island map, finder, board and harbor log in text mode.",
    );
    document.body.dataset.render = "fallback";
    for (const id of ["play", "ambient", "wide", "label"]) $(id).hidden = true;
    $("life").hidden = true;
    $("guide").focus();
    upd();
  }
})();
function byReady() {
  document.body.dataset.render = "ready";
  st.focus = "all";
  $("loading").hidden = true;
  upd();
  frame();
  lastDraw = performance.now();
  requestAnimationFrame(raf);
}
window.director = {
  starts,
  total,
  beats: beats.map((b) => b[1]),
  get ev() {
    return ev;
  },
  jump,
  find: finder,
  board,
  signals,
  frame(t) {
    if (!capturing) {
      capturing = true;
      resize();
    }
    st.time = t;
    st.ambient = t;
    st.record = false;
    st.panel = "";
    st.focus = "follow";
    st.selected = "";
    st.labels = true;
    st.weather = "fresh";
    st.load = "normal";
    frame(true);
    return $("hud").toDataURL("image/jpeg", 0.9);
  },
  snapshot(t) {
    return snapshot(t).items.map((a) => [a.id, a.area, a.status, a.result]);
  },
  resume() {
    capturing = false;
    resize();
  },
  mode(m) {
    st.load = m;
    frame();
  },
  health(m) {
    st.weather = m;
    frame();
  },
};
