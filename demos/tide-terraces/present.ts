import { beats, starts, stageAt, places, byPlace, snapshot, total } from "./voyage.ts";
export function presenter(gl, hud, D) {
  let c = hud.getContext("2d"),
    hit = [];
  function box(x, y, w, h, color, r = 7) {
    c.fillStyle = color;
    c.beginPath();
    c.roundRect(x, y, w, h, r);
    c.fill();
  }
  function type(
    x,
    y,
    msg,
    size = 13,
    color = "#f6f1df",
    font = "600",
    face = "Arial",
    align = "left",
  ) {
    c.fillStyle = color;
    c.textAlign = align;
    c.font = font + " " + size + "px " + face;
    c.textBaseline = "middle";
    c.fillText(msg, x, y);
  }
  function wrap(text, len) {
    let rows = [""];
    for (let w of text.split(" ")) {
      let i = rows.length - 1,
        v = rows[i];
      if ((v + " " + w).length > len) rows.push(w);
      else rows[i] = (v ? v + " " : "") + w;
    }
    return rows;
  }
  function panel(k, title, lines, x = 28, y = 100) {
    let ww = 284;
    box(x, y, ww, 54 + lines.length * 19, "#0a2029ed", 9);
    type(x + 13, y + 16, k, 10, "#eac788", "700", "monospace");
    type(x + 13, y + 38, title, 19, "#fff0d3", "normal", "Georgia");
    lines.forEach((l, i) => type(x + 13, y + 61 + i * 19, l, 12, "#d0ded9", "500"));
  }
  return {
    get hits() {
      return hit;
    },
    draw(st, e, cinema = false) {
      let j = e.j,
        b = beats[j],
        dt = st.time - starts[j],
        kind = b[6],
        rec = e.record,
        obs = D.watch[st.recindex];
      c.setTransform(hud.width / 1200, 0, 0, hud.height / 675, 0, 0);
      if (cinema) c.drawImage(gl, 0, 0, 1200, 675);
      else c.clearRect(0, 0, 1200, 675);
      hit = [];
      let shade = c.createLinearGradient(0, 0, 0, 92);
      shade.addColorStop(0, "#071724d9");
      shade.addColorStop(1, "#08172000");
      c.fillStyle = shade;
      c.fillRect(0, 0, 1200, 94);
      if (!st.mobile) type(21, 31, "The whole shift", 29, "#fff1d9", "normal", "Georgia");
      if (!st.mobile)
        type(
          1175,
          24,
          rec
            ? "RECORDED FLEET   /   " + obs.at.slice(11, 19) + " UTC"
            : "DESIGN REHEARSAL   /   EXAMPLE RECORDS",
          11,
          "#e2e9df",
          "600",
          "monospace",
          "right",
        );
      let occupied = [];
      if (st.labels) {
        for (let l of e.areas) {
          if (rec && !["review", "publish"].includes(l.area)) continue;
          if (
            !rec &&
            st.focus === "follow" &&
            b[4] !== "all" &&
            l.area !== b[4] &&
            l.area !== "review" &&
            l.area !== "publish"
          )
            continue;
          let x = l.pt[0] * 1200,
            y = l.pt[1] * 675 - (st.mobile ? 31 : 19);
          if (x < 47 || x > 1151 || y < 80 || y > (cinema ? 537 : 631)) continue;
          const focus = b[4] === l.area || st.focus === l.area;
          let val =
            e.weather === "unavailable"
              ? "—"
              : e.weather === "partial"
                ? "≥" + l.count
                : e.weather === "stale"
                  ? "last " + l.count
                  : l.count;
          let s = (st.mobile ? l.title.split(" ")[0] : l.title) + "  " + val;
          let sz = st.mobile ? 29 : 14;
          c.font = "600 " + sz + "px Arial";
          let w = c.measureText(s).width + 18;
          let yy = y;
          for (let k = 0; k < 3; k++) {
            if (
              !occupied.some(
                (q) => Math.abs(q[0] - x) < (q[2] + w) / 2 + 2 && Math.abs(q[1] - yy) < sz + 14,
              )
            )
              break;
            yy -= sz + 14;
          }
          if (yy < 70) continue;
          occupied.push([x, yy, w]);
          let pathY = y + 11;
          if (yy + 12 < pathY) {
            c.strokeStyle = "#bfcdb473";
            c.beginPath();
            c.moveTo(x, yy + 10);
            c.lineTo(x, pathY);
            c.stroke();
          }
          box(x - w / 2, yy - sz * 0.5 - 6, w, sz + 12, focus ? "#244d4bed" : "#0a202bdc", 5);
          type(x, yy + 1, s, sz, focus ? "#ffe2a8" : "#ece9d5", "650", "Arial", "center");
          hit.push({ x: x - w / 2, y: yy - sz * 0.5 - 6, w, h: sz + 12, id: l.area });
        }
      }
      if (e.selected) {
        const target = e.picks.find((p) => p.id === e.selected);
        if (target) {
          const x = target.p[0] * 1200,
            y = target.p[1] * 675;
          c.strokeStyle = "#ffdf86";
          c.lineWidth = 2.5;
          c.beginPath();
          c.ellipse(x, y + 12, 29, 10, 0, 0, Math.PI * 2);
          c.stroke();
          box(x - 58, y + 26, 116, 23, "#ffe19a");
          type(x, y + 38, target.id, 14, "#132e31", "700", "Arial", "center");
        }
      }
      // A conversation belongs to two neighboring, stationary residents, not the queue.
      if (
        !rec &&
        e.weather === "fresh" &&
        !st.panel &&
        !st.selected &&
        !st.act &&
        st.focus === "all" &&
        st.ambient % 25 > 15 &&
        st.ambient % 25 < 22
      ) {
        const a = e.picks.filter((p) => p.p[1] > 0.33 && p.p[1] < 0.82);
        let pair = null;
        for (let p of a) {
          const near = a.find(
            (q) => q !== p && Math.abs(q.p[0] - p.p[0]) < 0.12 && Math.abs(q.p[1] - p.p[1]) < 0.062,
          );
          if (near) {
            pair = [p, near];
            break;
          }
        }
        if (pair) {
          const second = st.ambient % 25 > 18.5;
          const point = pair[second ? 1 : 0].p;
          const x = Math.max(119, Math.min(1081, point[0] * 1200)),
            y = point[1] * 675 - 39;
          const line = e.numMail
            ? ["Already reviewed?", "Yes. Waiting on the mail."]
            : ["Is that my footprint?", "No, you walk sideways."];
          box(x - 103, y - 16, 206, 31, "#fff1d8", 13);
          type(x, y, line[second ? 1 : 0], 14, "#233439", "600", "Arial", "center");
          c.fillStyle = "#fff1d8";
          c.beginPath();
          c.moveTo(x - 7, y + 13);
          c.lineTo(x + 5, y + 13);
          c.lineTo(x, y + 23);
          c.fill();
        }
      }
      const expired = e.weather === "stale" || e.weather === "unavailable";
      const liveInset =
        !expired && cinema && window.cinemaPanels && (kind === "find" || kind === "board" || rec);
      if (expired && !st.panel && !rec) {
        panel(
          "SIGNAL TOWER",
          e.weather === "stale" ? "Expired observation" : "Observation unavailable",
          ["No current worker locations.", "No outcome inferred from a missing crab."],
          846,
          79,
        );
      } else if (!rec && st.focus === "follow" && !st.panel) {
        if (kind === "find" && !liveInset)
          panel(
            "LIGHTHOUSE   /   FINDER",
            dt < 1.8 ? "Which #184?" : "reef#184 · Pull request",
            dt < 1.8
              ? ["reef#184  ·  PR at intake", "shoal#184  ·  issue in review"]
              : ["Located on Intake Beach", "Selection only. No review started."],
            875,
            80,
          );
        if (kind === "review" || kind === "check")
          panel(
            "CURRENT OBSERVATION",
            "Review desk",
            ["Head and evidence under review", "Verdict is advisory; item stays open."],
            875,
            78,
          );
        if (kind === "board" && !liveInset)
          panel(
            "NOTICEBOARD   /   NEXT ACTION",
            "Hands wanted",
            [
              "01   Small, reproduced issue",
              "02   PR needs real proof",
              "03   Existing PR needs review",
              "04   Maintainer decision needed",
            ],
            860,
            76,
          );
        if (kind === "decline")
          panel(
            "POLICY CHECK",
            "#408 · close vetoed",
            ["No eligible close retry", "Command finishes; no close claimed."],
            32,
            80,
          );
        if (kind === "wait") {
          let who = dt < 2.4 ? "“Is it our turn?”" : "“Not until a person decides.”";
          let hx = e.positions["reef#310"];
          panel("HAMMOCK COVE   /   #310", who, ["Parked for a decision, not repairing."], 825, 76);
        }
        if (kind === "weather")
          panel(
            "SIGNAL TOWER",
            e.weather === "partial" ? "Partial observation" : "Observation unavailable",
            ["Unknown does not mean zero.", "No outcome inferred from a missing crab."],
            846,
            79,
          );
      }
      if (rec && cinema && !liveInset)
        panel(
          "REAL OBSERVATION",
          "Read the actual fleet",
          [
            obs.review.active +
              " review slots occupied · " +
              obs.publication.active +
              " publishing",
            "Apply in 24h: " + String(D.apply.totals?.closed ?? "unknown") + " closed",
            "Coverage: " + (D.coverage.coverage_status || "unknown"),
            "Public item sample: " + D.refs.length + " references",
          ],
          32,
          78,
        );
      if (liveInset) {
        let key = rec
          ? "log"
          : kind === "find"
            ? dt < 1.8
              ? "either"
              : "found"
            : dt < 3.8
              ? "board"
              : "work";
        let im = window.cinemaPanels[key];
        if (im) {
          let w = 310,
            h = (w * im.height) / im.width,
            x = 865,
            y = 75;
          box(x - 2, y - 2, w + 4, h + 4, "#adc3abbb", 8);
          c.drawImage(im, x, y, w, h);
        }
      }
      if (cinema) {
        let q = c.createLinearGradient(0, 504, 0, 675);
        q.addColorStop(0, "#06151c00");
        q.addColorStop(0.57, "#081a22e3");
        q.addColorStop(1, "#081a22fc");
        c.fillStyle = q;
        c.fillRect(0, 505, 1200, 170);
        type(
          28,
          554,
          "PORT LOG   /   " +
            String(j + 1).padStart(2, "0") +
            " OF " +
            beats.length +
            "     •     " +
            b[1].toUpperCase(),
          12,
          "#e4c182",
          "650",
          "monospace",
        );
        type(27, 586, b[2], 31, "#fff1db", "normal", "Georgia");
        let lines = wrap(b[3], 125);
        lines.forEach((l, i) => type(28, 620 + i * 20, l, 16, "#d1ded7", "400"));
        c.fillStyle = "#e1b76d";
        c.fillRect(0, 672, (1200 * st.time) / total, 3);
      }
    },
  };
}
