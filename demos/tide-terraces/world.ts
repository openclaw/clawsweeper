import * as T from "three";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
const TAU = 2 * Math.PI;
let seed = 221207;
function R() {
  seed = (1664525 * seed + 1013904223) >>> 0;
  return seed / 4294967296;
}
const rg = (a, b) => a + (b - a) * R(),
  V = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);
const coast = (a) =>
  1 + 0.06 * Math.sin(3 * a + 0.35) + 0.055 * Math.cos(5 * a) + 0.03 * Math.sin(8 * a + 0.8);
const rpos = (x, z) => {
  let a = Math.atan2(z / 6.05, x / 10.45);
  return Math.hypot(x / 10.45, z / 6.05) / coast(a);
};
export function ground(x, z) {
  let r = rpos(x, z);
  return (
    0.61 +
    0.075 * Math.cos(0.53 * x + 0.17 * z) +
    0.075 * Math.sin(0.86 * z) -
    1.12 * Math.pow(Math.max(0, (r - 0.77) / 0.3), 1.4)
  );
}
export async function makeWorld(scene, assets) {
  let tex = {};
  await Promise.all(
    ["sand", "wood", "stone", "thatch"].map(async (k) => {
      let t = await new T.TextureLoader().loadAsync(assets[k]);
      t.colorSpace = T.SRGBColorSpace;
      t.wrapS = t.wrapT = T.RepeatWrapping;
      t.anisotropy = 4;
      tex[k] = t;
    }),
  );
  let materials = new Map(),
    batch = new T.Group();
  scene.add(batch);
  let mat = (col, kind = "") => {
    let key = col + kind;
    if (!materials.has(key))
      materials.set(
        key,
        new T.MeshStandardMaterial({
          color: col,
          map: tex[kind] || null,
          bumpMap: tex[kind] || null,
          bumpScale: kind === "stone" ? 0.055 : kind === "" ? 0 : 0.024,
          roughness: kind === "wood" ? 0.76 : 0.92,
          side: T.DoubleSide,
        }),
      );
    return materials.get(key);
  };
  let groups = new Map();
  function mesh(g, m, x, y, z, sx = 1, sy = 1, sz = 1, rx = 0, ry = 0, rz = 0) {
    let o = new T.Mesh(g, m);
    o.position.set(x, y, z);
    o.scale.set(sx, sy, sz);
    o.rotation.set(rx, ry, rz);
    batch.add(o);
    return o;
  }
  const cube = new T.BoxGeometry(),
    ball = new T.SphereGeometry(1, 14, 9),
    rockG = new T.IcosahedronGeometry(1, 1),
    log = new T.CylinderGeometry(1, 1, 1, 12),
    log8 = new T.CylinderGeometry(1, 1, 1, 8);
  function box(x, y, z, sx, sy, sz, m, rot = 0) {
    return mesh(cube, m, x, y, z, sx, sy, sz, 0, rot);
  }
  function oval(x, y, z, sx, sy, sz, m) {
    return mesh(ball, m, x, y, z, sx, sy, sz);
  }
  function beam(a, b, r, m, rr = r) {
    let A = V(...a),
      B = V(...b),
      o = mesh(
        rr === r ? log : new T.CylinderGeometry(rr / r, 1, 1, 9),
        m,
        ...A.clone().lerp(B, 0.5).toArray(),
        r,
        B.distanceTo(A),
        r,
      );
    o.quaternion.setFromUnitVectors(V(0, 1, 0), B.sub(A).normalize());
    return o;
  }
  function rope(a, b, sag = 0.14, m = mat("#baaa82"), thick = 0.027) {
    let A = V(...a),
      B = V(...b),
      mid = A.clone().lerp(B, 0.5);
    mid.y -= sag;
    let pts = [A, mid, B];
    return mesh(new T.TubeGeometry(new T.CatmullRomCurve3(pts), 12, thick, 5, false), m, 0, 0, 0);
  }
  const posts = mat("#aa896d", "wood"),
    bark = mat("#a0876d", "wood"),
    edge = mat("#ac875c", "wood"),
    timber = mat("#ba9f83", "wood"),
    dark = mat("#5d5650", "wood"),
    iron = mat("#344546"),
    brass = mat("#aa8f59"),
    paper = mat("#e6d9b6"),
    red = mat("#b14432"),
    shadow = new T.MeshBasicMaterial({
      color: 0x302c29,
      transparent: true,
      opacity: 0.21,
      depthWrite: false,
    });
  const foliage = [mat("#4d7555"), mat("#718854"), mat("#304f51"), mat("#698565")];
  const lightPos = [
    [-6.8, 1.65],
    [-2.35, -1.8],
    [-1, 4.0],
    [4.9, -1.1],
    [8.05, 1.65],
    [-8.3, -1.2],
    [2.7, 3.25],
  ];
  // A deeply curved sand shelf, with wet sand and lantern pools mixed into the continuous ground mesh.
  {
    let g = new T.BufferGeometry(),
      ps = [],
      uv = [],
      cl = [],
      idx = [],
      N = 156,
      M = 29;
    for (let m = 0; m <= M; m++) {
      let f = 0.001 + (m / M) * 1.095;
      for (let i = 0; i <= N; i++) {
        let a = (TAU * i) / N,
          rx = 10.45 * coast(a),
          rz = 6.05 * coast(a),
          x = rx * f * Math.cos(a),
          z = rz * f * Math.sin(a),
          y = ground(x, z) + 0.016 * Math.sin(4 * x + z) * Math.sin(4 * z);
        ps.push(x, y, z);
        uv.push(x * 0.72, z * 0.72);
        let c = new T.Color("#cdc7b2").lerp(
          new T.Color("#677d7b"),
          Math.min(1, Math.max(0, (f - 0.83) * 4.0)),
        );
        let L = 0;
        for (let [lx, lz] of lightPos) L += Math.exp(-((x - lx) ** 2 + (z - lz) ** 2) / 2.1);
        c.lerp(new T.Color("#ffe5ae"), Math.min(0.82, L * 0.75));
        cl.push(c.r, c.g, c.b);
        if (m && i) {
          let k = m * (N + 1) + i;
          idx.push(k, k - 1, k - N - 2, k, k - N - 2, k - N - 1);
        }
      }
    }
    g.setAttribute("position", new T.Float32BufferAttribute(ps, 3));
    g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
    g.setAttribute("color", new T.Float32BufferAttribute(cl, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    let m = new T.MeshStandardMaterial({
      map: tex.sand,
      bumpMap: tex.sand,
      bumpScale: 0.065,
      vertexColors: true,
      side: T.DoubleSide,
      roughness: 0.95,
    });
    let o = new T.Mesh(g, m);
    o.receiveShadow = true;
    scene.add(o);
  }
  const stoneM = ["#8d9290", "#707d7b", "#aaa18d", "#83908d", "#696e70"].map((x) =>
    mat(x, "stone"),
  );
  function rock(x, y, z, sx, sy, sz) {
    let o = mesh(
      rockG,
      stoneM[Math.floor(R() * stoneM.length)],
      x,
      y,
      z,
      sx,
      sy,
      sz,
      rg(-0.32, 0.32),
      rg(0, 6),
      rg(-0.3, 0.3),
    );
    return o;
  }
  for (let i = 0; i < 130; i++) {
    let a = (i * TAU) / 130 + 0.014 * R(),
      f = rg(0.93, 1.0),
      x = f * 10.45 * coast(a) * Math.cos(a),
      z = f * 6.05 * coast(a) * Math.sin(a);
    if (a > 0.85 && a < 2.1 && R() > 0.12) continue;
    let s = rg(0.18, 0.62);
    rock(x, Math.max(-0.12, ground(x, z)) + 0.03, z, s * 1.4, s * 0.61, s);
  }
  function wall(ax, az, rx, rz, from, to, step) {
    for (let a = from; a < to; a += step) {
      let x = ax + rx * Math.cos(a),
        z = az + rz * Math.sin(a),
        s = rg(0.26, 0.36),
        y = ground(x, z);
      rock(x, y + 0.19, z, s * 1.55, s, rg(0.32, 0.47));
      if (R() > 0.48) rock(x + 0.06, y + 0.37, z, s * 0.96, s * 0.57, s * 0.73);
    }
  }
  wall(-4.27, 0.02, 3.2, 2.42, 2.35, 5.74, 0.15);
  wall(-4.27, 0.02, 3.2, 2.42, -0.2, 0.89, 0.15);
  wall(1.0, 3.0, 1.85, 1.09, 0.06, 1.38, 0.23);
  wall(1.0, 3.0, 1.85, 1.09, 2.28, 2.91, 0.23);
  for (let i = 0; i < 120; i++) {
    let x = rg(-9.5, 9.5),
      z = rg(-5, 5);
    if (rpos(x, z) > 0.94 || R() < 0.52) continue;
    let s = rg(0.025, 0.1);
    rock(x, ground(x, z) + s * 0.15, z, s * 1.2, s * 0.55, s * 0.8);
  }
  function palm(x, z, h, lean = 0.6, az = 0) {
    let y = ground(x, z),
      arr = [];
    for (let i = 0; i <= 9; i++) {
      let t = i / 9;
      arr.push([x + Math.cos(az) * lean * t * t, y + h * t, z + Math.sin(az) * lean * t * t]);
      if (i) {
        beam(arr[i - 1], arr[i], h * 0.036 * (1 - 0.48 * t), bark, h * 0.036 * (0.97 - 0.48 * t));
        let p = arr[i];
        oval(
          p[0],
          p[1],
          p[2],
          h * 0.032 * (1 - 0.4 * t),
          h * 0.008,
          h * 0.033 * (1 - 0.4 * t),
          dark,
        );
      }
    }
    let [cx, cy, cz] = arr[9];
    for (let n = 0; n < 12; n++) {
      let a = (n * TAU) / 12 + rg(-0.14, 0.14),
        len = h * rg(0.4, 0.75),
        lift = h * rg(0.11, 0.31),
        drop = h * rg(0.16, 0.33);
      let pts = [];
      for (let j = 0; j <= 12; j++) {
        let t = j / 12;
        pts.push(
          V(
            cx + len * t * Math.cos(a),
            cy + lift * Math.sin(t * Math.PI) - drop * t * t,
            cz + len * t * Math.sin(a),
          ),
        );
      }
      let vv = [],
        ii = [];
      for (let j = 0; j < 12; j++) {
        let p = pts[j],
          q = pts[j + 1],
          f = (j + 0.5) / 12,
          bread = len * 0.13 * (0.2 + 0.8 * Math.sin(Math.PI * f));
        for (let sign of [-1, 1]) {
          let bx = q.x + sign * bread * -Math.sin(a) + Math.cos(a) * len * 0.07,
            bz = q.z + sign * bread * Math.cos(a) + Math.sin(a) * len * 0.07,
            by = q.y - 0.12 - bread * 0.25;
          let n = vv.length / 3;
          vv.push(p.x, p.y, p.z, q.x, q.y, q.z, bx, by, bz);
          ii.push(n, n + 1, n + 2);
        }
      }
      let g = new T.BufferGeometry();
      g.setAttribute("position", new T.Float32BufferAttribute(vv, 3));
      g.setIndex(ii);
      g.computeVertexNormals();
      mesh(g, foliage[n % 4], 0, 0, 0);
      rope(pts[0].toArray(), pts[4].toArray(), -0.15, foliage[1], 0.025);
    }
  }
  palm(-8.0, -2.7, 4.6, 0.85, 0.6);
  palm(-6.75, -3.9, 4.1, -0.75, 0.2);
  palm(3.1, -4.4, 3.9, 0.9, 2.0);
  palm(8.4, -2.95, 3.6, -0.65, 0.8);
  palm(-9.35, -0.65, 3.15, 0.4, 1.1);
  for (let i = 0; i < 48; i++) {
    let a = R() * TAU,
      f = rg(0.7, 0.89),
      x = f * 10.45 * coast(a) * Math.cos(a),
      z = f * 6.05 * coast(a) * Math.sin(a);
    if (z > 1.5 && x > -5 && x < 6) continue;
    for (let j = 0; j < 5; j++) {
      let ph = R() * TAU,
        l = rg(0.15, 0.35);
      let o = oval(
        x + Math.cos(ph) * l * 0.4,
        ground(x, z) + 0.12,
        z + Math.sin(ph) * l * 0.4,
        0.055,
        l,
        0.08,
        foliage[j % 4],
      );
      o.rotation.z = Math.cos(ph) * 0.7;
      o.rotation.x = Math.sin(ph) * 0.8;
    }
  }
  function deck(x, z, w, d, lev) {
    for (let i = 0; i < Math.ceil(w / 0.24); i++) {
      let bx = x - w / 2 + 0.12 + i * 0.24;
      box(bx, lev, z, 0.227, 0.155, d + rg(-0.035, 0.035), [timber, edge, posts][i % 3]);
      for (let y of [-1, 1]) oval(bx, lev + 0.079, z + y * (d * 0.43), 0.019, 0.011, 0.019, iron);
    }
    for (let xx of [x - w * 0.43, x, x + w * 0.43])
      for (let zz of [z - d * 0.4, z + d * 0.4]) {
        beam([xx, -0.45, zz], [xx, lev + 0.15, zz], 0.1, posts);
        for (let k = 0; k < 2; k++)
          mesh(
            new T.TorusGeometry(0.108, 0.017, 5, 12),
            mat("#b0a482"),
            xx,
            lev + 0.1 - k * 0.06,
            zz,
            1,
            1,
            1,
            Math.PI / 2,
          );
      }
  }
  const dockY = 1.02;
  deck(7.85, 0.0, 6.5, 2.7, dockY);
  for (let x of [5.0, 7.15, 9.3, 10.9]) {
    beam([x, dockY, -1.21], [x, dockY + 0.78, -1.21], 0.08, posts);
    if (x !== 10.9)
      rope([x, dockY + 0.55, -1.21], [Math.min(x + 2.15, 10.9), dockY + 0.55, -1.21], 0.22);
  }
  for (let x of [8.9, 10.9]) beam([x, dockY, 1.2], [x, dockY + 0.43, 1.2], 0.1, posts);
  rope([8.9, dockY + 0.33, 1.2], [10.9, dockY + 0.33, 1.2], 0.13);
  function roof(x, y, z, w, d, h) {
    let g = new T.BufferGeometry(),
      p = [],
      uv = [];
    for (let sign of [-1, 1]) {
      let z1 = z + (sign * d) / 2;
      let a = [x - w / 2, y + h, z],
        b = [x + w / 2, y + h, z],
        f = [x + w / 2, y, z1],
        e = [x - w / 2, y, z1];
      p.push(...a, ...b, ...e, ...b, ...f, ...e);
      uv.push(0, 0, 3, 0, 0, 1, 3, 0, 3, 1, 0, 1);
      for (let i = 0; i < 62; i++) {
        let px = x - w / 2 + (w * i) / 61,
          zz = z1 + rg(-0.06, 0.06);
        beam(
          [px, y + 0.14, zz - sign * 0.2],
          [px + rg(-0.025, 0.025), y - rg(0.02, 0.13), zz],
          0.023,
          mat(i % 3 ? "#b79a62" : "#d2bd83", "thatch"),
        );
      }
    }
    g.setAttribute("position", new T.Float32BufferAttribute(p, 3));
    g.setAttribute("uv", new T.Float32BufferAttribute(uv, 2));
    g.computeVertexNormals();
    mesh(g, mat("#b2a683", "thatch"), 0, 0, 0);
    beam([x - w * 0.52, y + h, z], [x + w * 0.52, y + h, z], 0.09, posts);
  }
  function hut(x, z, w, d, y) {
    deck(x, z, w + 0.25, d + 0.22, y);
    for (let dx of [-1, 1])
      for (let dz of [-1, 1])
        beam(
          [x + dx * w * 0.46, y, z + dz * d * 0.43],
          [x + dx * w * 0.46, y + 1.67, z + dz * d * 0.43],
          0.085,
          posts,
        );
    for (let i = 0; i < 12; i++)
      box(
        x - w * 0.49 + (w * (i + 0.5)) / 12,
        y + 0.72,
        z - d * 0.44,
        w / 12 - 0.025,
        1.36,
        0.1,
        [timber, posts, dark][i % 3],
      );
    for (let i = 0; i < 7; i++)
      box(
        x + w * 0.46,
        y + 0.55,
        z - d * 0.43 + ((i + 0.45) * d * 0.86) / 7,
        0.09,
        1.05,
        (d * 0.86) / 7 - 0.01,
        posts,
      );
    beam([x - w * 0.5, y + 1.52, z + d * 0.45], [x + w * 0.5, y + 1.52, z + d * 0.45], 0.075, edge);
    roof(x, y + 1.59, z, w + 0.9, d + 0.94, 0.91);
    for (let i = 0; i < 4; i++)
      box(x - 0.5 + i * 0.18, y + 0.43, z - d * 0.34, 0.16, 0.6, 0.12, paper);
  }
  hut(5.9, -2.16, 2.55, 1.6, 0.89);
  hut(-4.0, -3.14, 2.86, 1.48, 0.8);
  function crate(x, y, z, size = 0.52) {
    box(x, y + size / 2, z, size, size, size, posts);
    for (let k of [-1, 1]) {
      box(x + k * size * 0.43, y + size * 0.51, z + size * 0.51, 0.055, size * 0.97, 0.035, edge);
      box(x, y + size * (k > 0 ? 0.89 : 0.12), z + size * 0.51, size, 0.06, 0.035, edge);
    }
    let o = box(x, y + 0.5 * size, z + size * 0.52, 0.05, size * 1.08, 0.042, dark);
    o.rotation.z = -0.75;
  }
  for (let pars of [
    [4.62, 1.02, -0.8, 0.62],
    [4.18, 0.77, -0.62, 0.48],
    [7.1, 1.13, -0.92, 0.42],
    [6.85, 1.13, -0.55, 0.35],
    [-6.7, 0.74, -2.2, 0.5],
    [-6.35, 0.74, -2.65, 0.4],
    [-6.75, 1.24, -2.2, 0.33],
  ])
    crate(...pars);
  function desk(x, z, angle = 0) {
    let y = ground(x, z);
    for (let dx of [-0.55, 0.55])
      for (let dz of [-0.2, 0.2]) box(x + dx, y + 0.27, z + dz, 0.078, 0.53, 0.08, dark);
    for (let i = 0; i < 3; i++) box(x, y + 0.56, z + (i - 1) * 0.18, 1.32, 0.1, 0.165, timber);
    box(x - 0.18, y + 0.627, z, 0.43, 0.018, 0.31, paper, 0.17);
    box(x + 0.24, y + 0.63, z - 0.03, 0.25, 0.037, 0.23, paper, -0.12);
    mesh(log8, iron, x + 0.46, y + 0.68, z + 0.075, 0.06, 0.15, 0.06);
    beam([x + 0.46, y + 0.73, z + 0.075], [x + 0.54, y + 0.96, z + 0.08], 0.012, mat("#d8c7a8"));
  }
  const seats = [
    [-5.5, 2.38],
    [-3.87, 2.54],
    [-2.22, 2.16],
    [-5.86, 0.8],
    [-4.25, 0.89],
    [-2.66, 0.6],
    [-5.53, -0.72],
    [-3.89, -0.7],
    [-2.18, -0.85],
    [-0.95, 0.4],
    [-0.6, 1.85],
    [-6.83, 1.85],
  ];
  for (let i of [0, 2, 4, 6, 8]) desk(seats[i][0] - 0.52, seats[i][1] - 0.42);
  function barrel(x, y, z, r = 0.25) {
    mesh(new T.CylinderGeometry(r * 0.9, r * 0.94, r * 2.45, 14), timber, x, y + 1.22 * r, z);
    for (let h of [0.22, 1.2, 2.17])
      mesh(
        new T.TorusGeometry(r * 0.91, 0.025, 5, 14),
        iron,
        x,
        y + h * r,
        z,
        1,
        1,
        1,
        Math.PI / 2,
      );
  }
  barrel(6.77, 1.1, -0.21, 0.23);
  barrel(7.3, 1.1, -0.37, 0.21);
  barrel(-6.1, ground(-6.1, -2.3), -2.3, 0.26);
  let flameMat = new T.MeshBasicMaterial({ color: 0xffe3aa, toneMapped: false });
  let lamps = [];
  function lam(x, z, base) {
    let y = base ?? ground(x, z),
      s = 0.8;
    beam([x, y, z], [x, y + 1.25, z], 0.052, iron);
    box(x, y + 1.26, z, 0.34, 0.069, 0.3, iron);
    oval(x, y + 1.43, z, 0.125, 0.22, 0.12, flameMat);
    for (let dx of [-1, 1])
      for (let dz of [-1, 1])
        beam(
          [x + dx * 0.12, y + 1.28, z + dz * 0.1],
          [x + dx * 0.094, y + 1.62, z + dz * 0.085],
          0.017,
          brass,
        );
    mesh(new T.ConeGeometry(0.225, 0.16, 6), iron, x, y + 1.68, z);
    lamps.push(V(x, y + 1.44, z));
  }
  for (let [x, z] of lightPos) lam(x, z, x > 4 && z < 1.5 ? dockY : undefined);
  let sling;
  function awning(x, z) {
    let y = ground(x, z),
      p = [];
    for (let k = 0; k < 16; k++) {
      let a = k / 16,
        b = (k + 1) / 16,
        mid = (t) => [x + (t - 0.5) * 2.5, y + 0.96 - 0.62 * Math.sin(t * Math.PI), z];
      let pa = mid(a),
        pb = mid(b);
      for (let f of [-1, 1]) {
        let w1 = 0.38 * Math.sin(a * Math.PI),
          w2 = 0.38 * Math.sin(b * Math.PI);
        p.push(
          ...pa,
          ...pb,
          pa[0],
          pa[1] + w1 * 0.33,
          z + f * w1,
          ...pb,
          pb[0],
          pb[1] + w2 * 0.33,
          z + f * w2,
          pa[0],
          pa[1] + w1 * 0.33,
          z + f * w1,
        );
      }
    }
    let g = new T.BufferGeometry();
    g.setAttribute("position", new T.Float32BufferAttribute(p, 3));
    g.computeVertexNormals();
    g.translate(-x, -y - 0.96, -z);
    sling = new T.Mesh(g, mat("#7b9e92"));
    sling.position.set(x, y + 0.96, z);
    scene.add(sling);
    for (let f of [-1, 1]) beam([x + 1.35 * f, y, z], [x + 1.25 * f, y + 1.03, z], 0.065, bark);
  }
  awning(-7.45, -2.0);
  // Brass and timber sorting rack: this is mail storage, not a third workflow.
  let rackX = 7.42,
    rackZ = 0.8;
  box(rackX, dockY + 0.3, rackZ, 1.92, 0.1, 0.7, timber);
  for (let k of [-1, 1]) {
    box(rackX + k * 0.91, dockY + 0.35, rackZ, 0.1, 0.68, 0.74, posts);
    box(rackX + k * 0.92, dockY + 0.05, rackZ, 0.12, 0.31, 0.66, dark);
  }
  box(rackX, dockY + 0.52, rackZ - 0.29, 1.87, 0.43, 0.1, edge);
  function stamp(x, y, z) {
    mesh(log8, red, x, y, z, 0.045, 0.012, 0.045);
  }

  // Moored clinker boat: ribbed planking, broad gunwale, thwarts, coil and mooring line.
  const ferry = new T.Group();
  scene.add(ferry);
  const firstBoatPart = batch.children.length;
  {
    let cx = 9.4,
      cz = 2.6;
    let sides = [-1, 1],
      len = 2.8;
    for (let sign of sides) {
      for (let j = 0; j < 14; j++) {
        let a = j / 14,
          b = (j + 1) / 14;
        let hull = (t, h) => [
          cx + (t - 0.5) * len,
          0.07 + h * 0.12 + 0.13 * Math.pow(Math.abs(t * 2 - 1), 2),
          cz + sign * (0.06 + 0.57 * Math.sin(t * Math.PI)) * (0.63 + h * 0.11),
        ];
        for (let h = 0; h < 4; h++) {
          let p = hull(a, h),
            q = hull(b, h),
            rn = h === 3 ? 0.065 : 0.08;
          beam(p, q, rn, h === 3 ? edge : h % 2 ? dark : posts);
        }
      }
    }
    for (let f of [0.23, 0.5, 0.72]) {
      let half = 0.52 * Math.sin(f * Math.PI);
      box(cx + (f - 0.5) * len, 0.4, cz, 0.19, 0.08, half * 1.73, timber);
    }
    beam([cx + 0.58, 0.44, cz - 0.32], [cx - 0.55, 0.5, cz + 0.21], 0.025, edge);
    for (let j = 0; j < 3; j++)
      mesh(
        new T.TorusGeometry(0.14 + j * 0.016, 0.014, 5, 16),
        mat("#cab58e"),
        cx - 0.15,
        0.47 + j * 0.02,
        cz,
        1,
        1,
        1,
        Math.PI / 2,
      );
  }
  // Working names are diegetic boards, never floating stage counts.
  function sign(x, y, z, word, w) {
    let ct = document.createElement("canvas");
    ct.width = 512;
    ct.height = 112;
    let a = ct.getContext("2d");
    a.fillStyle = "#20383b";
    a.fillRect(0, 0, 512, 112);
    a.strokeStyle = "#ad9b71";
    a.lineWidth = 4;
    a.strokeRect(7, 7, 498, 98);
    a.font = "bold 46px Georgia";
    a.textAlign = "center";
    a.textBaseline = "middle";
    a.fillStyle = "#f4e6be";
    a.fillText(word, 256, 58);
    let tx = new T.CanvasTexture(ct);
    tx.colorSpace = T.SRGBColorSpace;
    let m = new T.MeshBasicMaterial({ map: tx, side: T.DoubleSide, toneMapped: false });
    mesh(new T.PlaneGeometry(w, (w * 112) / 512), m, x, y, z);
    box(x, y, z - 0.056, w + 0.05, (w * 112) / 512 + 0.035, 0.065, dark);
  }
  for (const part of batch.children.slice(firstBoatPart)) ferry.add(part);
  sign(-4, 2.08, -2.25, "REVIEW HOUSE", 2.4);
  sign(5.9, 2.18, -1.26, "MAIL OFFICE", 1.98);
  sign(rackX, dockY + 0.31, rackZ + 0.38, "RETRY RACK", 1.0);
  // Handfuls of papers, sealing wax, cloth, well-used stools and the brass dock bell.
  for (let [x, z] of [
    [-4.85, 1.97],
    [-3.21, 0.37],
    [-6.35, -1.03],
  ]) {
    let y = ground(x, z);
    for (let j = 0; j < 3; j++) {
      box(x, y + 0.64 + j * 0.017, z, 0.34, 0.016, 0.22, paper, 0.04 * j - 0.12);
      box(x - 0.028, y + 0.65 + j * 0.017, z + 0.047, 0.17, 0.004, 0.012, dark, 0.08);
    }
  }
  beam([8.32, dockY + 0.2, 0.2], [8.32, dockY + 1.28, 0.2], 0.045, iron);
  beam([8.32, dockY + 1.26, 0.2], [8.64, dockY + 1.26, 0.2], 0.04, brass);
  mesh(new T.CylinderGeometry(0.048, 0.15, 0.195, 14), brass, 8.61, dockY + 1.11, 0.2);
  oval(8.61, dockY + 0.99, 0.2, 0.04, 0.05, 0.04, iron);
  for (let z of [-1, 1])
    for (let i = 0; i < 5; i++)
      rope(
        [-8.48, ground(-7.4, -2) + 0.87, -2 + z * 0.03],
        [-7.25, ground(-7.4, -2) + 0.43, -2 + z * (0.09 + i * 0.055)],
        0.19,
        mat("#dcbd92"),
        0.01,
      );

  // Lighthouse crown, panes, gallery rail and the rising spiral of pale masonry.
  {
    let x = -8.55,
      z = -1.36,
      y = ground(x, z);
    mesh(new T.CylinderGeometry(0.41, 0.63, 2.62, 20), mat("#d5c9a7", "stone"), x, y + 1.31, z);
    for (let h of [0.55, 1.6])
      mesh(
        new T.CylinderGeometry(0.566 - 0.09 * h, 0.58 - 0.09 * h, 0.28, 20),
        mat("#b4634e"),
        x,
        y + h,
        z,
      );
    for (let i = 0; i < 5; i++) {
      let a = 0.63 * i;
      box(
        x + 0.51 * Math.sin(a),
        y + 0.4 + i * 0.4,
        z + 0.52 * Math.cos(a),
        0.12,
        0.21,
        0.067,
        iron,
        a,
      );
    }
    mesh(log, iron, x, y + 2.7, z, 0.66, 0.1, 0.66);
    for (let j = 0; j < 8; j++) {
      let a = (j * Math.PI) / 4;
      beam(
        [x + 0.49 * Math.cos(a), y + 2.72, z + 0.49 * Math.sin(a)],
        [x + 0.49 * Math.cos(a), y + 3.49, z + 0.49 * Math.sin(a)],
        0.032,
        brass,
      );
    }
    oval(x, y + 3.06, z, 0.245, 0.34, 0.245, flameMat);
    lamps.push(V(x, y + 3.06, z));
    mesh(new T.ConeGeometry(0.65, 0.46, 9), mat("#506568"), x, y + 3.65, z);
    beam([x, y + 3.8, z], [x, y + 4.08, z], 0.025, brass);
  }
  // The noticeboard is a human handoff, not a repair workshop.
  {
    let x = 0.32,
      z = -2.78,
      y = ground(x, z);
    for (let dx of [-1.02, 1.02]) beam([x + dx, y, z], [x + dx, y + 1.95, z], 0.09, posts);
    box(x, y + 1.12, z, 2.2, 1.25, 0.15, dark);
    for (let i = 0; i < 4; i++) {
      let px = x - 0.78 + i * 0.51;
      box(px, y + 1.16 + (i % 2) * 0.08, z + 0.095, 0.39, 0.53, 0.028, paper);
      mesh(ball, red, px, y + 1.39 + (i % 2) * 0.08, z + 0.13, 0.041, 0.04, 0.022);
    }
    roof(x, y + 1.84, z, 2.75, 0.68, 0.32);
    sign(x, y + 1.64, z + 0.1, "NOTICEBOARD", 1.88);
    barrel(x - 1.4, y, z + 0.3, 0.22);
  }
  // Guarded side jetty. This gate is intentionally off the review → publication route.
  {
    let x = 3.8,
      z = 2.82,
      y = ground(x, z);
    for (let dx of [-1, 1]) {
      beam([x + dx * 0.86, y - 0.08, z], [x + dx * 0.86, y + 1.17, z], 0.09, posts);
      oval(x + dx * 0.86, y + 1.2, z, 0.125, 0.1, 0.125, brass);
    }
    sign(x, y + 1.37, z, "GUARDED APPLY", 1.67);
    for (let i = 0; i < 7; i++) {
      box(x, y - 0.003, z + (i - 3) * 0.22, 1.74, 0.075, 0.205, timber);
    }
  }
  wall(-6.6, -0.42, 1.32, 1.16, 2.75, 5.1, 0.33);
  wall(4.0, 3.95, 1.77, 1.04, -0.2, 1.47, 0.24);
  {
    let x = 5.29,
      z = 3.62,
      y = ground(x, z);
    box(x, y + 0.35, z, 1.05, 0.12, 0.61, posts);
    for (let f of [-1, 1]) box(x + f * 0.4, y + 0.16, z, 0.1, 0.35, 0.45, dark);
    for (let i = 0; i < 4; i++)
      box(x + i * 0.025, y + 0.45 + i * 0.035, z, 0.46, 0.03, 0.32, paper, -0.12);
    beam([x + 0.49, y, z], [x + 0.49, y + 1.06, z], 0.035, posts);
    box(x + 0.69, y + 0.94, z, 0.39, 0.2, 0.025, mat("#b48e76"));
  }
  {
    let x = -3.22,
      z = 4.28,
      y = ground(x, z);
    for (let i = 0; i < 3; i++) {
      let o = mesh(
        new T.TorusGeometry(0.255, 0.07, 10, 22),
        i === 1 ? mat("#dcab68") : mat("#b1c4b0"),
        x + i * 0.45,
        y + 0.1,
        z + 0.06 * Math.sin(i),
        1,
        1,
        1,
        Math.PI / 2,
      );
    }
  }
  {
    let x = 1.86,
      z = 0.0,
      y = ground(x, z);
    for (let sgn of [-1, 1]) box(x + sgn * 0.4, y + 0.24, z, 0.23, 0.48, 0.58, stoneM[2]);
    for (let i = 0; i <= 8; i++) {
      let a = (i * Math.PI) / 8;
      let o = box(
        x + 0.42 * Math.cos(a),
        y + 0.42 + 0.43 * Math.sin(a),
        z,
        0.24,
        0.23,
        0.61,
        stoneM[i % 4],
      );
      o.rotation.z = a;
    }
    box(x, y + 0.3, z - 0.21, 0.71, 0.56, 0.05, mat("#2d3835"));
    sign(x, y + 0.95, z + 0.085, "LOST PROPERTY", 1.18);
  }
  // Collapse immutable scenery by material before rendering; the articulated cast stays separate.
  batch.updateMatrixWorld(true);
  for (let o of batch.children) {
    let geo = o.geometry.index ? o.geometry.toNonIndexed() : o.geometry.clone();
    if (!geo.getAttribute("uv"))
      geo.setAttribute(
        "uv",
        new T.Float32BufferAttribute(new Float32Array(geo.getAttribute("position").count * 2), 2),
      );
    for (let k of Object.keys(geo.attributes))
      if (!["position", "normal", "uv"].includes(k)) geo.deleteAttribute(k);
    geo.applyMatrix4(o.matrixWorld);
    if (!groups.has(o.material)) groups.set(o.material, []);
    groups.get(o.material).push(geo);
  }
  batch.removeFromParent();
  for (let [m, gs] of groups) {
    let g = mergeGeometries(gs);
    let o = new T.Mesh(g, m);
    o.castShadow = o.receiveShadow = true;
    scene.add(o);
    for (let v of gs) v.dispose();
  }
  let glowCanvas = document.createElement("canvas");
  glowCanvas.width = glowCanvas.height = 64;
  let ct = glowCanvas.getContext("2d");
  let gg = ct.createRadialGradient(32, 32, 0, 32, 32, 32);
  gg.addColorStop(0, "rgba(255,233,167,.9)");
  gg.addColorStop(0.16, "rgba(255,194,102,.42)");
  gg.addColorStop(0.47, "rgba(255,163,55,.14)");
  gg.addColorStop(1, "rgba(255,150,45,0)");
  ct.fillStyle = gg;
  ct.fillRect(0, 0, 64, 64);
  let map = new T.CanvasTexture(glowCanvas);
  let sprites = [];
  for (let l of lamps) {
    let s = new T.Sprite(
      new T.SpriteMaterial({
        map,
        transparent: true,
        depthWrite: false,
        blending: T.AdditiveBlending,
        toneMapped: false,
      }),
    );
    s.position.copy(l);
    s.scale.setScalar(0.97);
    scene.add(s);
    sprites.push(s);
  }
  for (let [x, z] of [
    [-4.2, 0.8],
    [6.3, -0.9],
    [1.4, 3.0],
    [-7.38, -0.52],
    [4.98, 3.7],
    [-3.95, 4.1],
  ]) {
    let l = new T.PointLight(0xffca81, 19, 6.4, 2);
    l.position.set(x, 2.45, z);
    scene.add(l);
  }
  return { sling, ferry, seats, dockY, lamps, sprites, ground, mat, rackX, rackZ };
}
