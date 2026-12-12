import * as T from "three";
import { createDisposalScope } from "./rig/lifecycle.ts";
import { makeWorld } from "./world.ts";
import { groundY, supportHeight as deck } from "./terrain.ts";
import { seascape } from "./sea.ts";
import { places, byPlace, beats, starts, snapshot, stageAt, jobs, total } from "./voyage.ts";
import { loadAuthoredHero } from "./rig/authored-hero-loader.ts";
import { loadAuthoredCrowd } from "./rig/authored-worker-loader.ts";
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x)),
  mix = (a, b, t) => a + (b - a) * t,
  sm = (t) => {
    t = clamp(t);
    return t * t * (3 - 2 * t);
  },
  v = (a) => new T.Vector3(...a),
  tau = Math.PI * 2;

const featureIds = {
  intake: "reef#184",
  admit: "reef#184",
  find: "reef#184",
  check: "reef#184",
  delivery: "reef#184",
  posted: "reef#184",
  hammock: "reef#273",
  burrow: "reef#272",
  taxi: "reef#274",
  chute: "reef#275",
  wait: "reef#310",
  accept: "reef#407",
  decline: "reef#408",
  returned: "reef#512",
};
const coords = {
  intake: [
    [-7.65, 0.76],
    [-7.28, 1.81],
    [-6.6, 2.22],
    [-7.94, 2.14],
    [-7.29, 2.6],
    [-6.83, 3.02],
  ],
  setup: [
    [-4.04, -2.02],
    [-5.58, -1.78],
    [-3.15, -1.76],
  ],
  review: [
    [-5.4, 2.25],
    [-3.8, 2.49],
    [-2.18, 2.18],
    [-5.86, 0.8],
    [-4.22, 0.9],
    [-2.7, 0.59],
    [-5.55, -0.78],
    [-3.88, -0.69],
    [-2.11, -0.84],
    [-0.93, 0.52],
    [-0.61, 1.82],
  ],
  publish: [
    [8.64, 0.48],
    [9.67, -0.43],
    [7.27, 0.23],
    [8.43, -0.88],
  ],
  hold: [
    [-6.8, -1.38],
    [-7.44, -1.81],
    [-7.6, -2.75],
    [-6.55, -2.52],
    [-6.18, -1.74],
    [-7.98, -0.85],
  ],
  advice: [
    [-0.66, -1.94],
    [0.43, -1.89],
    [1.48, -2.11],
    [1.24, -1.3],
  ],
  gate: [
    [3.6, 2.1],
    [4.65, 2.13],
  ],
  return: [
    [5.16, 4.14],
    [5.99, 3.85],
  ],
  rest: [
    [-3.57, 4.57],
    [-2.72, 4.65],
    [-4.18, 4.23],
    [-2.07, 4.26],
    [-3.6, 3.82],
  ],
  washed: [[-3, 7]],
};
const routeMap = new Map();
for (let s of [0, ...starts.map((v, i) => v + Number(beats[i][5]) - 0.01)]) {
  for (let a of snapshot(s).items) {
    for (let area of [a.area, a.prev]) {
      let k = area + ":" + a.id;
      if (!routeMap.has(k))
        routeMap.set(k, [...routeMap.keys()].filter((q) => q.startsWith(area + ":")).length);
    }
  }
}
function position(a, area) {
  let group = coords[area] || coords.intake,
    i = routeMap.get(area + ":" + a.id) ?? a.order % 18;
  let [x, z] = group[i % group.length];
  if (i >= group.length) {
    let r = Math.floor(i / group.length);
    x += 0.52 * Math.sin(i * 1.93);
    z += 0.32 * (r % 3);
  }
  return [x, deck(x, z), z];
}
export async function createStage(canvas, assets) {
  const scope = createDisposalScope();
  try {
    return await initialize(canvas, assets, scope);
  } catch (error) {
    scope.dispose();
    throw error;
  }
}
async function initialize(canvas, assets, scope) {
  const poseCache = new Map();
  let rend = new T.WebGLRenderer({
    canvas,
    antialias: true,
    preserveDrawingBuffer: true,
    alpha: false,
  });
  scope.defer(() => rend.dispose());
  rend.setPixelRatio(1);
  rend.shadowMap.enabled = true;
  rend.shadowMap.type = T.PCFSoftShadowMap;
  rend.shadowMap.autoUpdate = false;
  rend.shadowMap.needsUpdate = true;
  rend.outputColorSpace = T.SRGBColorSpace;
  rend.toneMapping = T.ACESFilmicToneMapping;
  rend.toneMappingExposure = 1.09;
  const scene = new T.Scene();
  scope.defer(() => {
    const resources = new Set<{ dispose(): void }>();
    scene.traverse((o) => {
      if (o.geometry) resources.add(o.geometry);
      if (o.shadow) resources.add(o.shadow);
      if (o.material)
        for (const material of [o.material].flat()) {
          resources.add(material);
          if (material.map) resources.add(material.map);
        }
    });
    for (const resource of resources) resource.dispose();
    scene.clear();
  });
  scene.fog = new T.FogExp2("#314857", 0.011);
  const cam = new T.PerspectiveCamera(42, 16 / 9, 0.1, 260),
    sea = seascape(scene);
  scene.add(new T.HemisphereLight(0x9fbdce, 0xb69c7f, 1.01));
  let sun = new T.DirectionalLight(0xf1dbba, 1.12);
  sun.position.set(-10, 16, -7);
  sun.castShadow = true;
  sun.shadow.mapSize.set(1536, 1536);
  Object.assign(sun.shadow.camera, {
    left: -17,
    right: 17,
    top: 14,
    bottom: -14,
    near: 0.2,
    far: 50,
  });
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.035;
  scene.add(sun);
  let rim = new T.DirectionalLight(0x88bad9, 0.71);
  rim.position.set(6, 8, -11);
  scene.add(rim);
  let env = await makeWorld(scene, assets),
    sig = new AbortController().signal,
    hero = await loadAuthoredHero(sig, groundY);
  scope.defer(() => hero.dispose());
  const crowd = await loadAuthoredCrowd(sig);
  scope.defer(() => crowd.dispose());
  crowd.setMobile(false);
  scene.add(hero.group, hero.chair, crowd.group);
  hero.group.scale.setScalar(0.82);
  hero.chair.scale.multiplyScalar(0.82);
  hero.chair.position.set(1.37, groundY(1.37, 3.0), 3.0);
  hero.chair.rotation.y = -0.15;
  let geo = new T.BoxGeometry(),
    wood = env.mat("#967657", "wood"),
    brass = env.mat("#b99c61"),
    muted = env.mat("#a18567", "wood"),
    cream = env.mat("#ecdab6"),
    seal = env.mat("#a83f34"),
    dark = env.mat("#404748");
  function bx(parent, x, y, z, w, h, d, m) {
    let o = new T.Mesh(geo, m);
    o.position.set(x, y, z);
    o.scale.set(w, h, d);
    parent.add(o);
    return o;
  }
  function grp() {
    let g = new T.Group();
    scene.add(g);
    return g;
  }
  let gate = grp();
  gate.position.set(2.96, groundY(3.8, 2.8), 2.81);
  for (let i = 0; i < 7; i++) bx(gate, 0.11 + i * 0.226, 0.49, 0, 0.14, 0.89, 0.09, wood);
  bx(gate, 0.82, 0.29, 0, 1.61, 0.11, 0.13, muted);
  bx(gate, 0.82, 0.7, 0, 1.61, 0.11, 0.13, muted);
  let cross = bx(gate, 0.8, 0.5, 0.07, 1.63, 0.08, 0.08, brass);
  cross.rotation.z = 0.34;
  let rails = grp();
  let posts = [];
  for (let i = 0; i < 6; i++) {
    let post = bx(rails, 0, 0.27, 0, 0.072, 0.55, 0.072, wood);
    posts.push(post);
  }
  let ropeMat = new T.LineBasicMaterial({ color: "#d7b789" }),
    rb = new T.BufferGeometry().setFromPoints(Array.from({ length: 21 }, () => new T.Vector3()));
  let rl = new T.Line(rb, ropeMat);
  rl.frustumCulled = false;
  rails.add(rl);
  let floats = [];
  for (let i = 0; i < 7; i++) {
    let g = grp();
    for (let j = 0; j < 3; j++) bx(g, 0, 0, (j - 1) * 0.22, 0.92, 0.11, 0.21, wood);
    bx(g, 0.28, 0, 0, 0.044, 0.15, 0.72, brass);
    bx(g, -0.28, 0, 0, 0.044, 0.15, 0.72, brass);
    floats.push(g);
  }
  let beam = new T.Mesh(
    new T.ConeGeometry(1, 1, 36, 1, true),
    new T.MeshBasicMaterial({
      color: "#f8d48d",
      transparent: true,
      opacity: 0.23,
      depthWrite: false,
      side: T.DoubleSide,
      blending: T.AdditiveBlending,
    }),
  );
  scene.add(beam);
  let ring = new T.Mesh(
    new T.TorusGeometry(0.6, 0.028, 8, 52),
    new T.MeshBasicMaterial({ color: "#ffdb89", toneMapped: false }),
  );
  ring.rotation.x = -Math.PI / 2;
  scene.add(ring);
  let envs = [];
  function makeLetter() {
    let l = grp();
    bx(l, 0, 0, 0, 0.52, 0.34, 0.035, cream);
    let w = new T.Mesh(new T.CylinderGeometry(0.061, 0.061, 0.015, 11), seal);
    w.rotation.x = Math.PI / 2;
    w.position.z = 0.026;
    l.add(w);
    let pl = new T.BufferGeometry().setFromPoints([
      v([-0.25, 0.15, 0.024]),
      v([0, -0.01, 0.025]),
      v([0.25, 0.15, 0.024]),
    ]);
    l.add(new T.Line(pl, new T.LineBasicMaterial({ color: "#967d63" })));
    return l;
  }
  for (let i = 0; i < 16; i++) envs.push(makeLetter());
  let loose = [];
  for (let i = 0; i < 35; i++) loose.push(bx(scene, 0, 0, 0, 0.54, 0.029, 0.35, cream));
  const sandMat = env.mat("#bfa981", "sand");
  let sandfx = [];
  for (let i = 0; i < 22; i++) {
    let o = new T.Mesh(new T.SphereGeometry(1, 10, 6), sandMat);
    scene.add(o);
    sandfx.push(o);
  }
  let toys = [];
  for (let i = 0; i < 12; i++)
    toys.push(bx(scene, 0, 0, 0, 0.08, 0.035, 0.08, i % 2 ? cream : wood));
  let tiny = grp();
  bx(tiny, 0, 0.11, 0, 0.026, 0.22, 0.029, wood);
  bx(tiny, 0, -0.032, 0, 0.134, 0.084, 0.04, brass);
  let penn = grp();
  bx(penn, 0, 0.28, 0, 0.026, 0.55, 0.025, wood);
  bx(penn, 0.11, 0.49, 0, 0.22, 0.13, 0.014, env.mat("#a2bf94"));
  let glassEyes = [];
  for (let i = 0; i < 2; i++) {
    let gg = grp(),
      ey = new T.Mesh(new T.SphereGeometry(0.055, 10, 7), cream),
      pup = new T.Mesh(new T.SphereGeometry(0.026, 9, 6), dark);
    ey.position.y = 0.13;
    pup.position.set(0, 0.13, 0.042);
    gg.add(ey, pup);
    bx(gg, 0, 0.064, 0, 0.025, 0.11, 0.025, wood);
    glassEyes.push(gg);
  }
  const feet = [];
  let footmat = new T.MeshBasicMaterial({
    color: 0x9f8662,
    transparent: true,
    opacity: 0.43,
    depthWrite: false,
  });
  for (let i = 0; i < 34; i++) {
    let o = new T.Mesh(new T.CircleGeometry(0.065, 9), footmat);
    o.rotation.x = -Math.PI / 2;
    scene.add(o);
    feet.push(o);
  }
  let shadowC = document.createElement("canvas");
  shadowC.width = shadowC.height = 64;
  let ct = shadowC.getContext("2d"),
    gr = ct.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, "rgba(20,21,19,.62)");
  gr.addColorStop(0.5, "rgba(35,35,28,.33)");
  gr.addColorStop(1, "transparent");
  ct.fillStyle = gr;
  ct.fillRect(0, 0, 64, 64);
  let shadowM = new T.MeshBasicMaterial({
    map: new T.CanvasTexture(shadowC),
    transparent: true,
    depthWrite: false,
  });
  let shadowG = new T.PlaneGeometry(),
    shadows = [];
  for (let i = 0; i < 42; i++) {
    let o = new T.Mesh(shadowG, shadowM);
    o.rotation.x = -Math.PI / 2;
    scene.add(o);
    shadows.push(o);
  }
  let canvOverlay = document.createElement("canvas"),
    ctx = canvOverlay.getContext("2d");
  let screen = [],
    picks = [],
    evidence = {},
    lastCam = "";
  const camps: any = {
    all: [[0.5, 9.0, 18.0], [0.04, 0.92, -0.1], 44],
    intake: [[-9.9, 4.95, 8.8], [-7.04, 1.25, 0.1], 43],
    setup: [[-7.9, 4.39, 8.6], [-4.07, 1.36, -1.2], 42],
    review: [[-6.71, 4.41, 9.12], [-3.71, 1.39, 0.03], 42],
    publish: [[11.28, 4.28, 8.26], [7.32, 1.58, -0.18], 42],
    hold: [[-9.85, 4.43, 7.67], [-6.95, 1.38, -1.17], 44],
    advice: [[-0.36, 4.4, 3.95], [0.34, 1.59, -2.5], 45],
    gate: [[6.0, 4.65, 8.67], [3.5, 1.22, 2.42], 42],
    return: [[8.72, 3.98, 10.21], [4.87, 1.32, 3.32], 44],
    rest: [[-3.48, 4.85, 12.4], [-2.94, 1.08, 4.04], 45],
    captain: [[3.37, 3.24, 7.29], [0.7, 1.27, 3.14], 39],
    cross: [[0.1, 7.44, 12.7], [-3.0, 1.31, -0.14], 45],
  };
  function project(x, y, z) {
    let p = v([x, y, z]).project(cam);
    return [(p.x + 1) * 0.5, (-p.y + 1) * 0.5];
  }
  function camera(k, previous, u) {
    let a = camps[k] || camps.all,
      b = camps[previous] || a;
    cam.position.copy(v(b[0]).lerp(v(a[0]), u));
    cam.lookAt(v(b[1]).lerp(v(a[1]), u));
    cam.fov = mix(b[2], a[2], u);
    cam.updateProjectionMatrix();
  }
  function frame(st, overlay) {
    let { time: t, ambient, selected, labels, focus, load, weather, record, recindex } = st;
    env.sling.scale.y = 1;
    let j = stageAt(t),
      beat = beats[j],
      dt = t - starts[j],
      kind = weather === "fresh" ? beat[6] : "weather",
      snap = snapshot(t, load);

    let k =
      focus === "follow"
        ? ["tunnel", "burrow", "hammock", "taxi", "chute"].includes(kind)
          ? "cross"
          : beat[4]
        : focus;
    if (st.act) k = ["sand", "feelers", "tidy", "shadow"].includes(st.act) ? "hold" : "captain";
    let previous = j ? beats[j - 1][4] : "all";
    if (j && ["hammock", "burrow", "taxi", "chute"].includes(beats[j - 1][6])) previous = "cross";
    camera(k, focus === "follow" && !record ? previous : k, focus === "follow" ? sm(dt / 0.85) : 1);
    if (record) camera(k === "follow" ? "all" : k, k === "follow" ? "all" : k, 1);
    if (st.orbit && k === "all") {
      const { angle, zoom } = st.orbit;
      cam.position.set(
        (18 * Math.sin(angle)) / zoom,
        10.85 / zoom,
        (16.2 * Math.cos(angle)) / zoom,
      );
      cam.lookAt(0, 1.02, 0.08);
      cam.updateProjectionMatrix();
    }
    if (k === "all") {
      const f = cam.aspect < 1.72 ? 1.72 / cam.aspect : 1;
      cam.fov = (2 * Math.atan(Math.tan((22 * Math.PI) / 180) * f) * 180) / Math.PI;
      cam.updateProjectionMatrix();
    }
    cam.updateMatrixWorld();
    let targetId = featureIds[kind];
    if (focus === "follow" && !record && ["hammock", "burrow", "taxi", "chute"].includes(kind)) {
      let a = snap.map.get(targetId);
      if (a) {
        let f = sm((t - a.move) / 4.5),
          fr = position(a, a.prev),
          to = position(a, a.area),
          cx = mix(fr[0], to[0], f),
          cz = mix(fr[2], to[2], f);
        if (kind === "taxi") {
          cx = mix(fr[0], to[0], sm((f - 0.22) / 0.53));
          cz =
            mix(fr[2], to[2], sm((f - 0.22) / 0.53)) +
            2.27 * Math.sin(Math.PI * sm((f - 0.22) / 0.53));
        }
        if (kind === "chute") {
          cx = f < 0.5 ? mix(fr[0], 1.84, sm(f / 0.34)) : mix(-3.18, to[0], sm((f - 0.56) / 0.42));
          cz = f < 0.5 ? mix(fr[2], 0.24, sm(f / 0.34)) : mix(0.05, to[2], sm((f - 0.56) / 0.42));
        }
        let u = sm(dt / 1.0);
        cam.position.lerp(v([cx - 1.8, 4.22, cz + 6.25]), u);
        let aim = v([
          cx,
          1.12 + (kind === "hammock" ? Math.sin(Math.PI * sm((f - 0.23) / 0.56)) * 0.6 : 0),
          cz,
        ]);
        if (u > 0.02) cam.lookAt(aim);
        cam.fov = mix(cam.fov, 42, u);
        cam.updateProjectionMatrix();
      }
    }
    cam.updateMatrixWorld();
    screen = [];
    picks = [];
    feet.forEach((p) => (p.visible = false));
    sandfx.forEach((p) => (p.visible = false));
    floats.forEach((f) => (f.visible = false));
    envs.forEach((f) => (f.visible = false));
    loose.forEach((f) => (f.visible = false));
    shadows.forEach((f) => (f.visible = false));
    ring.visible = beam.visible = false;
    toys.forEach((o) => (o.visible = false));
    tiny.visible = penn.visible = false;
    glassEyes.forEach((o) => (o.visible = false));
    let poses = [],
      helper = null,
      rendered = new Set(),
      posLog = {},
      grpCounts = {},
      pop = 0;
    let cap = st.mobile ? 20 : 31;
    const hull = weather === "unavailable" || weather === "stale";
    const effectiveSel = hull ? "" : selected || (!record && j === 1 ? "reef#184" : "");
    function shade(x, y, z, sz) {
      if (pop >= shadows.length) return;
      let o = shadows[pop++];
      o.visible = true;
      o.position.set(x, y + 0.027, z);
      o.scale.set(sz * 1.95, sz * 1.31, 1);
    }
    function initPose(x, y, z, a, n, scale = 0.63) {
      // Locomotion tracks object identity, not the current draw index.
      const pose = poseCache.get(a.id) ?? {};
      poseCache.set(a.id, pose);
      return Object.assign(pose, {
        x,
        y,
        z,
        heading: Math.sin(a.order * 2.13) * 0.42,
        scale,
        phase: a.order * 1.34 + 0.22,
        opacity: 1,
        variant: a.variant,
        motion: "idle",
        personality: {},
        key: a.id,
      });
    }
    let surge = !record && snap.counts.intake > 12;
    rails.visible = surge;
    let ww = Math.min(3.3, 1 + snap.counts.intake * 0.049);
    let linePts = [];
    posts.forEach((p, i) => {
      let a = -0.7 + i * 0.64,
        x = -6.1 + ww * Math.cos(a) * 0.82,
        z = 0.63 + ww * Math.sin(a) * 0.93;
      p.position.set(x, groundY(x, z) + 0.29, z);
      if (i) {
        let a = posts[i - 1].position;
        for (let q = 0; q < 4; q++) {
          let f = q / 4;
          linePts.push(
            v([
              mix(a.x, x, f),
              mix(a.y, p.position.y, f) + 0.23 - 0.13 * Math.sin(f * Math.PI),
              mix(a.z, z, f),
            ]),
          );
        }
      }
    });
    linePts.push(posts[5].position.clone().add(v([0, 0.23, 0])));
    if (surge) rb.setFromPoints(linePts);
    let rows = snap.items.slice();
    rows.sort((a, b) => a.order - b.order);
    if (record) {
      rows = [];
      let o = window.D.watch[recindex];
      for (let [lane, area] of [
        ["review", "review"],
        ["publication", "publish"],
      ])
        for (let i = 0; i < o[lane].active; i++)
          rows.push({
            id: lane + " slot " + (i + 1),
            area,
            prev: area,
            order: i,
            variant: i % 5 === 3 ? 1 : 0,
            move: -100,
            journey: "",
            tag: "",
            status: "Observed occupied slot",
            history: [],
          });
    }
    const arr = rows.filter((a) => a.area !== "washed" || t - a.move < 4.85);
    const orderAreas = places.map((x) => x[0]);
    let visibleRows = [];
    for (let i = 0; i < arr.length; i++) {
      let changed = false;
      for (let ar of [...orderAreas, "washed"]) {
        let row = arr.filter((a) => a.area === ar)[i];
        if (row) {
          visibleRows.push(row);
          changed = true;
        }
      }
      if (!changed) break;
    }
    let floatIndex = 0;
    for (let a of visibleRows) {
      if (hull || poses.length >= cap || (a.id === "reef#620" && j < 11 && !record)) continue;
      let ar = a.area,
        tar = position(a, ar),
        fr = position(a, a.prev),
        age = t - a.move,
        n = a.order;
      let p = initPose(...tar, a, n);
      let movement = record || weather !== "fresh" ? "" : a.journey;
      let f = sm(age / (movement === "walk" ? 2.1 : 4.5));
      let transit = movement && age >= 0 && age < 4.51;
      if (surge && ar === "intake" && a.order >= 20) {
        let ii = a.order - 20,
          c = ii % 5,
          r = Math.floor(ii / 5);
        p.x = -7.84 + c * 0.57 + 0.1 * Math.sin(r);
        p.z = 0.32 + r * 0.61;
        p.y = groundY(p.x, p.z);
        p.scale = 0.48;
      }
      if (ar === "washed" && (!transit || movement !== "tide")) continue;
      if (ar === "review" || ar === "publish") p.motion = n % 3 ? "carry" : "gesture";
      if (ar === "hold" || ar === "advice") {
        p.personality.look = (1 + Math.sin(ambient * 0.85 + n)) * 0.3;
        p.personality.glanceYaw = Math.sin(ambient * 0.9 + n) * 0.2;
      }
      if (transit) {
        if (movement === "walk") {
          p.x = mix(fr[0], tar[0], f);
          p.z = mix(fr[2], tar[2], f) - Math.sin(Math.PI * f) * 0.42;
          p.y = deck(p.x, p.z);
          p.motion = f < 1 ? "walk" : p.motion;
        }
        if (movement === "hammock") {
          let launch = sm((f - 0.23) / 0.56),
            board = sm(f / 0.11),
            stretch = Math.sin(Math.PI * clamp((f - 0.08) / 0.17));
          env.sling.scale.y =
            1 + 0.41 * stretch - 0.24 * Math.sin(Math.PI * clamp((f - 0.25) / 0.11));
          p.x = mix(mix(fr[0], -7.45, board), tar[0], launch);
          p.z = mix(mix(fr[2], -2, board), tar[2], launch);
          p.y =
            deck(p.x, p.z) +
            Math.sin(Math.PI * launch) * 2.15 +
            (0.39 - 0.23 * stretch) * board * (1 - launch);
          p.motion = "hammock";
          p.heading = -0.3 + launch * 0.7;
          p.personality.paper = true;
        }
        if (movement === "tunnel" || movement === "detour") {
          p.x = mix(fr[0], tar[0], f);
          p.z = mix(fr[2], tar[2], f) + 0.7 * Math.sin(f * Math.PI);
          p.y = deck(p.x, p.z);
          let peek = movement === "detour" ? Math.sin(clamp((f - 0.4) / 0.15) * Math.PI) * 0.34 : 0;
          p.scale *= Math.max(0.004, 1 - sm(f / 0.2) + sm((f - 0.74) / 0.24) + peek);
          p.motion = "burrow";
          if (
            (movement === "detour" && f > 0.39 && f < 0.59) ||
            (movement === "tunnel" && f > 0.74 && f < 0.86)
          ) {
            for (let ei = 0; ei < 2; ei++) {
              let ee = glassEyes[ei];
              ee.visible = true;
              ee.position.set(p.x + (ei - 0.5) * 0.112, deck(p.x, p.z) + 0.035, p.z + 0.06);
            }
          }
          for (let u = 0; u < 6; u++) {
            let o = sandfx[(movement === "detour" ? 8 : 0) + u],
              q = clamp(f - u * 0.025),
              x = mix(fr[0], tar[0], q),
              z = mix(fr[2], tar[2], q) + 0.7 * Math.sin(q * Math.PI);
            o.position.set(x, deck(x, z) + 0.02, z);
            o.scale.set(0.13 - u * 0.012, 0.085 - u * 0.007, 0.12);
            o.visible = f > 0.08 && f < 0.88;
          }
        }
        if (movement === "taxi") {
          let ride = sm((f - 0.22) / 0.53),
            x = mix(fr[0], tar[0], ride),
            z = mix(fr[2], tar[2], ride) + 2.27 * Math.sin(ride * Math.PI);
          helper = {
            ...initPose(x, deck(x, z), z, { id: "taxi", order: 0, variant: 1 }, 0, 1.04),
            motion: "walk",
            heading: 0.92,
          };
          p.x = x + mix(-0.57, 0, sm(f / 0.24)) + 0.52 * sm((f - 0.77) / 0.23);
          p.z = z + 0.14;
          p.y = deck(x, z) + 0.81 * (sm(f / 0.23) - sm((f - 0.76) / 0.22));
          p.scale = 0.52;
          p.motion = "carry";
          helper.heading = 1.15;
        }
        if (movement === "chute") {
          let toIn = sm(f / 0.34),
            out = sm((f - 0.57) / 0.4);
          p.x = f < 0.55 ? mix(fr[0], 1.84, toIn) : mix(-3.18, tar[0], out);
          p.z = f < 0.55 ? mix(fr[2], 0.24, toIn) : mix(0.05, tar[2], out);
          p.y = deck(p.x, p.z);
          p.scale *= f < 0.55 ? 1 - sm((f - 0.21) / 0.16) : sm((f - 0.57) / 0.19);
          p.motion = "burrow";
          let o = envs[12];
          o.visible = f < 0.29 || f > 0.65;
          o.scale.setScalar(0.48);
          o.position.set(p.x + 0.22, p.y + 0.19 + 0.16 * (1 - toIn), p.z + 0.14);
        }
        if (movement === "tide") {
          p.x = mix(fr[0], fr[0] * 1.1 - 1.28, f);
          p.z = mix(fr[2], 6.45 + (n % 3) * 0.42, f);
          p.y = Math.max(0.18, groundY(p.x, p.z)) + 0.13 + 0.05 * Math.sin(ambient * 2 + n);
          p.motion = "float";
          p.scale = 0.5 * (1 - sm((f - 0.82) / 0.18));
          let fl = floats[floatIndex++];
          if (fl) {
            fl.visible = f < 0.99;
            fl.position.set(p.x, p.y - 0.14, p.z);
            fl.scale.setScalar(Math.max(0.001, 1 - sm((f - 0.84) / 0.16)));
            fl.rotation.z = 0.06 * Math.sin(ambient + n);
          }
          p.personality.shellHide = n % 2 ? 0.4 : 0;
        }
        if (age < 2.4 && movement === "walk" && n % 3 === 0) {
          for (let u = 0; u < 6; u++) {
            let q = clamp(f - u * 0.045);
            let fx = mix(fr[0], tar[0], q),
              fz = mix(fr[2], tar[2], q) - Math.sin(q * Math.PI) * 0.42;
            let o = feet[u];
            o.visible = true;
            o.position.set(fx + (u % 2 ? 0.07 : -0.07), deck(fx, fz) + 0.025, fz);
          }
        }
      }
      if (kind === "wait" && ar === "hold")
        p.personality = {
          ...p.personality,
          look: 0.75,
          feelers: a.variant === 3 ? Math.abs(Math.sin(ambient * 2)) : 0,
          shellHide: a.variant === 1 ? 0.22 + 0.18 * Math.sin(ambient) : 0,
          duck: a.variant === 0 ? 0.25 * Math.abs(Math.sin(ambient * 2)) : 0,
        };
      if (
        weather === "fresh" &&
        (effectiveSel === a.id ||
          (!record && !effectiveSel && targetId === a.id && focus === "follow"))
      ) {
        if (effectiveSel === a.id)
          p.personality.finderWave = 0.85 * Math.abs(Math.sin(ambient * 3));
        ring.visible = true;
        ring.position.set(p.x, p.y + 0.04, p.z);
        ring.scale.setScalar(0.92 + 0.06 * Math.sin(ambient * 3));
        let start = v([-8.55, groundY(-8.55, -1.36) + 3.06, -1.36]),
          end = v([p.x, p.y + 0.1, p.z]),
          axis = start.clone().sub(end);
        beam.visible = kind === "find" || !!selected;
        beam.position.copy(start.clone().lerp(end, 0.5));
        beam.quaternion.setFromUnitVectors(v([0, 1, 0]), axis.clone().normalize());
        beam.scale.set(0.57, axis.length(), 0.57);
      }
      if (st.act === "step" && a.id === "reef#407") {
        p.x = 3.25;
        p.z = 2.24;
        p.y = groundY(p.x, p.z);
        p.personality.legLift = Math.abs(Math.sin(ambient * 2));
      } else if (kind === "accept" && a.id === "reef#407")
        p.personality.legLift = Math.sin(clamp(dt / 6) * Math.PI) * 0.75;
      if (p.scale < 0.012) {
      } else {
        shade(p.x, deck(p.x, p.z), p.z, p.scale);
        rendered.add(a.id);
        picks.push({ id: a.id, p: project(p.x, p.y + p.scale * 0.55, p.z) });
        posLog[a.id] = [p.x, p.y, p.z];
      }
      poses.push(p);
    }
    let act =
      st.act ||
      (!record && kind === "wait"
        ? ["sand", "feelers", "tidy", "shadow"][Math.floor(dt / 1.3) % 4]
        : !record && kind === "board"
          ? "brush"
          : !record && kind === "accept"
            ? "paper"
            : "");
    let decorative = 0;
    if (act && !record && !hull) {
      let ax = -6.16,
        az = -0.94,
        ay = groundY(ax, az),
        cycle = 0.5 + 0.5 * Math.sin(ambient * 2);
      const resident = (x, z, variant, personality) => {
        let pp = {
          ...initPose(
            x,
            groundY(x, z),
            z,
            { id: "resident-" + variant, order: variant + 40, variant },
            0,
            0.52,
          ),
          motion: "gesture",
          personality,
        };
        poses.push(pp);
        shade(x, pp.y, z, 0.51);
        decorative++;
      };
      if (["sand", "feelers", "tidy", "shadow"].includes(act)) {
        resident(ax, az, act === "tidy" ? 1 : act === "feelers" ? 3 : 0, {
          feelers: act === "feelers" ? cycle : 0,
          look: 0.7,
          glanceYaw: 0.3,
          legLift: act === "sand" ? cycle * 0.65 : 0,
        });
        resident(ax + 0.83, az + 0.12, act === "sand" ? 2 : 0, {
          duck: act === "feelers" ? cycle * 0.8 : 0,
          glanceYaw: -0.38,
          look: 0.65,
        });
        let N = act === "sand" ? 8 : act === "tidy" ? 5 : act === "shadow" ? 7 : 0;
        for (let i = 0; i < N; i++) {
          let o = toys[i];
          o.visible = true;
          let x = ax + 0.29 + (i % 3) * 0.12,
            z = az + 0.51 + Math.floor(i / 3) * 0.12;
          if (act === "tidy") x += 0.25 * sm(cycle - (i % 3) * 0.17);
          if (act === "shadow") {
            x = ax + 0.2 - i * 0.1;
            z = az + 0.4 + i * 0.024;
          }
          o.position.set(x, groundY(x, z) + 0.03, z);
          o.scale.set(
            act === "shadow" ? 0.022 : 0.056,
            act === "shadow" ? 0.025 : act === "sand" ? 0.025 : 0.08,
            act === "shadow" ? 0.1 : 0.061,
          );
          if (act === "sand" && i > 4) o.visible = cycle < 0.74;
        }
      }
    }
    crowd.update(poses, ambient, helper);
    let captainPos = [0.09, 3.64],
      br = kind === "board" || kind === "wait" || !!st.act,
      patrol = !record && kind === "accept" ? sm(dt / 2) * (1 - sm((dt - 3.75) / 1.9)) : 0;
    let x = mix(captainPos[0], 2.66, patrol),
      z = mix(captainPos[1], 2.38, patrol);
    let rest =
      st.act === "break"
        ? 0.94 * (1 - sm(((ambient % 7) - 2.8) / 1.4))
        : br
          ? 0.82 * sm(dt / 0.9) * (1 - sm((dt - 3.4) / 1.4))
          : 0;
    x = mix(x, 1.37, rest);
    z = mix(z, 3.0, rest);
    hero.group.position.set(x, deck(x, z), z);
    hero.group.rotation.y = -0.2 + patrol * 0.5;
    let inspect = (1 + Math.sin(ambient * 0.52)) * 0.43;
    hero.update(
      ambient,
      rest > 0.55 ? "rest" : "sweep",
      0.78,
      patrol,
      {
        walking: patrol > 0.1 ? 0.4 : 0,
        sweeping: (1 - rest) * 0.64,
        resting: rest,
        broomCarry: patrol * 0.38,
      },
      {
        inspect: act === "bristles" ? 0.91 : br ? 0.64 : inspect * 0.45,
        brush: act === "brush" ? 0.85 : 0,
        broomLook: inspect,
        notice: br ? sm((dt - 3.5) / 0.45) * (1 - sm((dt - 4.4) / 0.5)) : 0,
      },
    );
    shade(x, deck(x, z), z, 1.05);
    if (act === "brush") {
      tiny.visible = true;
      tiny.position.set(x + 0.57 + Math.sin(ambient * 2) * 0.11, groundY(x, z) + 0.69, z + 0.47);
      tiny.rotation.z = 0.48 * Math.sin(ambient * 2);
    }
    if (act === "paper" || act === "step") {
      let f = st.act ? (ambient % 7) / 7 : clamp(dt / 5);
      let page = envs[13];
      page.visible = true;
      page.scale.setScalar(0.61);
      page.position.set(x + 0.66, groundY(x, z) + 0.53 - 0.46 * Math.sin(f * Math.PI), z + 0.23);
      if (st.act === "step") page.position.set(3.11, groundY(3.11, 2.42) + 0.046, 2.42);
      page.rotation.x = -0.4 - 0.65 * Math.sin(f * Math.PI);
      penn.visible = f > 0.37;
      penn.position.set(3.05, groundY(3.05, 2.18), 2.18);
    }

    let numMail = record
      ? window.D.watch[recindex].publication.backoff
      : snap.items.filter((a) => a.area === "publish" && a.tag === "backoff").length;
    for (let i = 0; i < Math.min(10, numMail); i++) {
      let e = envs[i];
      e.visible = !hull;
      e.scale.setScalar(1);
      e.position.set(6.95 + (i % 6) * 0.2, 1.76 + Math.floor(i / 6) * 0.06, 0.8);
      e.rotation.set(-0.16, -0.16, 0.035);
    }
    let sheets = record ? window.D.watch[recindex].review.backoff : snap.counts.intake;
    for (let i = 0; i < Math.min(35, sheets); i++) {
      let q = loose[i];
      q.visible = !hull;
      q.position.set(-6.77 + (i % 3) * 0.016, 1.29 + i * 0.029, -2.17);
      q.rotation.y = Math.sin(i) * 0.1;
    }
    // One sealed letter moves from quay to hull. A retry stays on the rack.
    const age = !record && kind === "posted" ? dt - 1 : -1;
    const sail = age < 0 || age >= 4 ? 0 : Math.sin(Math.PI * sm((age - 0.92) / 3.08));
    env.ferry.position.set(sail * 2.63, 0.036 * Math.sin(ambient * 1.54), sail * 1.04);
    if (age >= 0 && age < 2.72) {
      const hand = sm(age / 0.9),
        letter = envs[14];
      letter.visible = true;
      letter.scale.setScalar(1.08);
      letter.position.set(
        mix(8.64, 9.33, hand) + env.ferry.position.x,
        mix(1.59, 0.76, hand) + 0.54 * Math.sin(hand * Math.PI),
        mix(0.46, 2.65, hand) + env.ferry.position.z,
      );
      letter.rotation.x = -0.38 * hand;
    }
    let gopen = !record && kind === "accept" && dt >= 3.45 ? sm((dt - 3.45) / 0.62) : 0;
    gate.rotation.y = -1.36 * gopen;
    sea.wide.value =
      k === "all" && (!st.orbit || st.orbit.zoom <= 1.15) && Math.abs(st.orbit?.angle || 0) < 0.32
        ? 1
        : 0;
    sea.tm.value = ambient;
    sea.tide.value = kind === "tide" ? Math.sin(Math.PI * clamp(dt / 5.5)) : 0;
    env.sprites.forEach((l, i) => l.scale.setScalar(0.98 + 0.048 * Math.sin(ambient * 2 + i)));
    rend.render(scene, cam);
    let list = places.map((a) => {
      let [area, title, px, pz] = a;
      let py = area === "publish" ? 1.58 : groundY(px, pz) + 0.98;
      let pt = project(px, py, pz);
      return {
        area,
        title,
        pt,
        count: record
          ? area === "review"
            ? window.D.watch[recindex].review.active
            : area === "publish"
              ? window.D.watch[recindex].publication.active
              : null
          : snap.counts[area],
      };
    });
    evidence = {
      selected: effectiveSel,
      rendered: [...rendered],
      picks: [...picks],
      visible: rendered.size,
      decorative,
      act,
      helper: !!helper,
      gateOpened: gopen > 0.0,
      tide: kind === "tide",
      weather,
      numMail,
      areas: list,
      positions: posLog,
      j,
      record,
      counts: snap.counts,
    };
    overlay(evidence);
    return evidence;
  }
  function resize(w, h) {
    rend.setSize(w, h, false);
    cam.aspect = w / h;
    cam.updateProjectionMatrix();
  }
  return {
    frame,
    resize,
    project,
    dispose: () => scope.dispose(),
    get evidence() {
      return evidence;
    },
  };
}
