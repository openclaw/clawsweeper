import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  CylinderGeometry,
  ExtrudeGeometry,
  PlaneGeometry,
  RingGeometry,
  Shape,
  SphereGeometry,
  Vector3,
} from "three";

/** One factory owns one resource pool; there is no process-wide GPU cache. */
export class ModelResources {
  private readonly resources = new Set<{ dispose(): void }>();
  private disposed = false;

  own<T extends { dispose(): void }>(resource: T): T {
    this.resources.add(resource);
    return resource;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const resource of this.resources) resource.dispose();
    this.resources.clear();
  }
}

export type PointTuple = readonly [number, number, number];

/** Construction metadata only; renderer passes and instance counts are separate. */
export function triangleCount(geometry: BufferGeometry): number {
  return (geometry.index?.count ?? geometry.getAttribute("position").count) / 3;
}

/** Keep authored widths/depths despite low profiles missing an equatorial sample. */
export function unitSphere(segments: number, rows: number): SphereGeometry {
  const sphere = new SphereGeometry(1, segments, rows);
  sphere.computeBoundingBox();
  const box = sphere.boundingBox!;
  sphere.scale(
    2 / (box.max.x - box.min.x),
    2 / (box.max.y - box.min.y),
    2 / (box.max.z - box.min.z),
  );
  return sphere;
}

export function ellipsoid(
  x: number,
  y: number,
  z: number,
  rx: number,
  ry: number,
  rz: number,
  segments = 8,
  rows = Math.max(2, Math.round(segments * 0.5)),
): BufferGeometry {
  return unitSphere(segments, rows).scale(rx, ry, rz).translate(x, y, z);
}

export function tint(geometry: BufferGeometry, color: number | string): BufferGeometry {
  const value = new Color(color);
  const count = geometry.getAttribute("position").count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = value.r;
    colors[i * 3 + 1] = value.g;
    colors[i * 3 + 2] = value.b;
  }
  geometry.setAttribute("color", new BufferAttribute(colors, 3));
  return geometry;
}

/** Merge factory-local parts into one indexed draw. Consumes its input geometries. */
export function mergeParts(parts: readonly BufferGeometry[]): BufferGeometry {
  let vertices = 0;
  let elements = 0;
  for (const part of parts) {
    const position = part.getAttribute("position");
    vertices += position.count;
    elements += part.index?.count ?? position.count;
    if (!part.getAttribute("normal")) part.computeVertexNormals();
  }
  const positions = new Float32Array(vertices * 3);
  const normals = new Float32Array(vertices * 3);
  const colors = new Float32Array(vertices * 3);
  const indices = vertices > 65535 ? new Uint32Array(elements) : new Uint16Array(elements);
  let vertexOffset = 0;
  let indexOffset = 0;
  for (const part of parts) {
    const position = part.getAttribute("position");
    const normal = part.getAttribute("normal");
    const color = part.getAttribute("color");
    for (let i = 0; i < position.count; i++) {
      const offset = (vertexOffset + i) * 3;
      positions[offset] = position.getX(i);
      positions[offset + 1] = position.getY(i);
      positions[offset + 2] = position.getZ(i);
      normals[offset] = normal.getX(i);
      normals[offset + 1] = normal.getY(i);
      normals[offset + 2] = normal.getZ(i);
      colors[offset] = color ? color.getX(i) : 1;
      colors[offset + 1] = color ? color.getY(i) : 1;
      colors[offset + 2] = color ? color.getZ(i) : 1;
    }
    const count = part.index?.count ?? position.count;
    for (let i = 0; i < count; i++) {
      indices[indexOffset++] = vertexOffset + (part.index ? part.index.getX(i) : i);
    }
    vertexOffset += position.count;
    part.dispose();
  }
  const result = new BufferGeometry();
  result.setAttribute("position", new BufferAttribute(positions, 3));
  result.setAttribute("normal", new BufferAttribute(normals, 3));
  result.setAttribute("color", new BufferAttribute(colors, 3));
  result.setIndex(new BufferAttribute(indices, 1));
  result.computeBoundingBox();
  result.computeBoundingSphere();
  return result;
}

/** A sculpted, capped tube, rather than a line or camera-facing ribbon. */
export function taperedTube(
  points: readonly PointTuple[],
  radii: readonly number[],
  segments = 6,
  sides = 4,
): BufferGeometry {
  if (points.length < 2 || radii.length < 2) {
    throw new Error("A model tube needs at least two control points and radii");
  }
  const curve = new CatmullRomCurve3(points.map(([x, y, z]) => new Vector3(x, y, z)));
  const frames = curve.computeFrenetFrames(segments, false);
  const positions: number[] = [];
  const normals: number[] = [];
  const length = Math.max(0.001, curve.getLength());
  const indices: number[] = [];
  const center = new Vector3();
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    curve.getPointAt(t, center);
    const sample = t * (radii.length - 1);
    const lo = Math.min(radii.length - 2, Math.floor(sample));
    const radius = (radii[lo] ?? 0) * (1 - sample + lo) + (radii[lo + 1] ?? 0) * (sample - lo);
    const normal = frames.normals[i]!;
    const binormal = frames.binormals[i]!;
    const tangent = frames.tangents[i]!;
    const slope = (((radii[lo + 1] ?? 0) - (radii[lo] ?? 0)) * (radii.length - 1)) / length;
    for (let side = 0; side <= sides; side++) {
      const angle = (side / sides) * Math.PI * 2;
      const a = Math.cos(angle) * radius;
      const b = Math.sin(angle) * radius;
      positions.push(center.x + normal.x * a + binormal.x * b);
      positions.push(center.y + normal.y * a + binormal.y * b);
      positions.push(center.z + normal.z * a + binormal.z * b);
      // Analytic normals stay round across the seam even on a 3–6 sided cross-section.
      const nx = normal.x * Math.cos(angle) + binormal.x * Math.sin(angle) - tangent.x * slope;
      const ny = normal.y * Math.cos(angle) + binormal.y * Math.sin(angle) - tangent.y * slope;
      const nz = normal.z * Math.cos(angle) + binormal.z * Math.sin(angle) - tangent.z * slope;
      const magnitude = Math.hypot(nx, ny, nz);
      normals.push(nx / magnitude, ny / magnitude, nz / magnitude);
      if (i < segments && side < sides) {
        const current = i * (sides + 1) + side;
        const next = current + sides + 1;
        indices.push(current, current + 1, next, next, current + 1, next + 1);
      }
    }
  }
  // Cap both ends. Degenerate duplicate seam vertices keep the silhouette closed.
  const start = points[0]!;
  const end = points[points.length - 1]!;
  const firstCenter = positions.length / 3;
  positions.push(...start, ...end);
  const startTangent = frames.tangents[0]!;
  const endTangent = frames.tangents[segments]!;
  normals.push(
    -startTangent.x,
    -startTangent.y,
    -startTangent.z,
    endTangent.x,
    endTangent.y,
    endTangent.z,
  );
  for (let side = 0; side < sides; side++) {
    indices.push(firstCenter, side + 1, side);
    const last = segments * (sides + 1) + side;
    indices.push(firstCenter + 1, last, last + 1);
  }
  const result = new BufferGeometry();
  result.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  result.setIndex(indices);
  result.setAttribute("normal", new BufferAttribute(new Float32Array(normals), 3));
  return result;
}

export function roundedBox(
  width: number,
  height: number,
  depth: number,
  radius = 0.035,
): BufferGeometry {
  const x = -width / 2;
  const y = -height / 2;
  const r = Math.min(radius, width / 3, height / 3, depth / 3);
  const shape = new Shape();
  shape.moveTo(x + r, y);
  shape.lineTo(x + width - r, y);
  shape.quadraticCurveTo(x + width, y, x + width, y + r);
  shape.lineTo(x + width, y + height - r);
  shape.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
  shape.lineTo(x + r, y + height);
  shape.quadraticCurveTo(x, y + height, x, y + height - r);
  shape.lineTo(x, y + r);
  shape.quadraticCurveTo(x, y, x + r, y);
  return new ExtrudeGeometry(shape, {
    depth: Math.max(0.001, depth - r),
    bevelEnabled: true,
    bevelSize: r * 0.5,
    bevelThickness: r * 0.5,
    bevelSegments: 1,
    steps: 1,
    curveSegments: 1,
  }).translate(0, 0, -(depth - r) / 2);
}

/** Crowd profile: 16x6 shell; hero profile: 18x10. Smooth normals, not flat shading. */
export function carapaceGeometry(master = false): BufferGeometry {
  const shell = unitSphere(master ? 18 : 16, master ? 10 : 6);
  const position = shell.getAttribute("position");
  const normal = shell.getAttribute("normal");
  const colors = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const x = position.getX(i);
    const y = position.getY(i);
    const z = position.getZ(i);
    const pear = master ? 1 - Math.max(0, y) * 0.21 : 1;
    const lower = master ? y : y < -0.55 ? -0.55 + (y + 0.55) * 0.4 : y;
    const scallop = !master && y < -0.3 && y > -0.95 ? Math.cos(Math.atan2(z, x) * 8) * 0.013 : 0;
    position.setXYZ(
      i,
      x * (master ? 0.82 : 0.47) * pear,
      lower * (master ? 0.69 : 0.31) + (master ? 0.91 : 0.53) + scallop,
      z * (master ? 0.58 : 0.335),
    );
    const nx = x / ((master ? 0.82 : 0.47) * pear);
    const ny = y / (master ? 0.69 : 0.31);
    const nz = z / (master ? 0.58 : 0.335);
    const normalLength = Math.hypot(nx, ny, nz);
    normal.setXYZ(i, nx / normalLength, ny / normalLength, nz / normalLength);
    const light = 0.88 + (y + 1) * 0.055 + Math.sin(x * 27 + z * 13) * Math.sin(y * 21) * 0.012;
    colors[i * 3] = light;
    colors[i * 3 + 1] = light;
    colors[i * 3 + 2] = light;
  }
  shell.setAttribute("color", new BufferAttribute(colors, 3));
  const parts: BufferGeometry[] = [shell];
  if (master) {
    // Low-relief shell freckles on the shoulders, never painted-on eyes or face.
    for (let side = -1; side <= 1; side += 2) {
      for (let i = 0; i < 5; i++) {
        const x = side * (0.36 + i * 0.069);
        const y = 1.28 - i * 0.064;
        const ny = (y - 0.91) / 0.69;
        const nx = x / (0.82 * (1 - Math.max(0, ny) * 0.21));
        const z = 0.58 * Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny));
        parts.push(
          tint(ellipsoid(x, y, z + 0.004, 0.032 + (i % 2) * 0.012, 0.025, 0.012, 6), "#c6b19b"),
        );
      }
    }
  } else {
    // The scalloped apron is shaped into the shell latitude, not a hidden dense tube.
    for (const side of [-1, 1]) {
      parts.push(
        ellipsoid(side * 0.433, 0.63, -0.065, 0.085, 0.031, 0.105, 4, 2).rotateZ(side * -0.08),
      );
      parts.push(
        taperedTube(
          [
            [side * 0.175, 0.78, 0.095],
            [side * 0.191, 0.876, 0.106],
            [side * 0.203, 0.935, 0.117],
          ],
          [0.047, 0.033, 0.043],
          2,
          4,
        ),
      );
      parts.push(ellipsoid(side * 0.203, 0.942, 0.121, 0.108, 0.111, 0.104, 6, 2));
    }
  }
  return mergeParts(parts);
}

/** The two curved fingers and their open notch are modeled in the silhouette. */
export function clawGeometry(master = false): BufferGeometry {
  return mergeParts([
    ellipsoid(0, -0.01, 0, 0.111, 0.147, 0.096, master ? 10 : 6),
    taperedTube(
      [
        [-0.061, 0.059, 0],
        [-0.108, 0.165, -0.003],
        [-0.084, 0.266, -0.003],
        [-0.022, 0.318, 0],
        [0.03, 0.322, 0],
      ],
      [0.074, 0.065, 0.044, 0.023, 0.002],
      master ? 8 : 4,
      master ? 6 : 4,
    ),
    taperedTube(
      [
        [0.056, -0.014, 0.006],
        [0.107, 0.081, 0.012],
        [0.113, 0.174, 0.013],
        [0.085, 0.23, 0.015],
        [0.051, 0.235, 0.014],
      ],
      [0.061, 0.05, 0.031, 0.018, 0.002],
      master ? 7 : 3,
      master ? 6 : 4,
    ),
  ]);
}

export function smileGeometry(master = false): BufferGeometry {
  const points: PointTuple[] = master
    ? [
        [-0.385, 1.094, 0.487],
        [-0.27, 0.984, 0.548],
        [0, 0.946, 0.587],
        [0.27, 0.984, 0.548],
        [0.385, 1.094, 0.487],
      ]
    : [
        [-0.17, 0.591, 0.313],
        [-0.115, 0.551, 0.333],
        [0, 0.538, 0.344],
        [0.115, 0.551, 0.333],
        [0.17, 0.591, 0.313],
      ];
  const radius = master ? 0.017 : 0.0105;
  const parts = [
    taperedTube(
      points,
      [radius * 0.45, radius, radius, radius, radius * 0.45],
      master ? 10 : 6,
      master ? 4 : 3,
    ),
  ];
  if (master) {
    for (const [x, y, z] of [points[0]!, points[points.length - 1]!]) {
      parts.push(ellipsoid(x, y + radius * 0.3, z, radius * 1.3, radius * 1.6, radius, 6));
    }
  }
  return mergeParts(parts);
}

export function bellyGeometry(master = false): BufferGeometry {
  return ellipsoid(
    0,
    master ? 0.49 : 0.335,
    master ? 0.045 : 0.015,
    master ? 0.64 : 0.385,
    master ? 0.29 : 0.192,
    master ? 0.45 : 0.288,
    master ? 14 : 8,
  );
}

export function bellySeamsGeometry(master = false): BufferGeometry {
  const scale = master ? 1.6 : 1;
  const parts: BufferGeometry[] = [];
  for (let row = 0; row < 2; row++) {
    const points: PointTuple[] = [];
    for (let i = 0; i <= 12; i++) {
      const a = -1.06 + (i / 12) * 2.12;
      const rx = master ? 0.64 : 0.385;
      const ry = master ? 0.29 : 0.192;
      const rz = master ? 0.45 : 0.288;
      const cy = master ? 0.49 : 0.335;
      const x = Math.sin(a) * rx * (row === 0 ? 0.88 : 0.72);
      const y =
        (master ? 0.38 - row * 0.074 : 0.26 - row * 0.049) + 0.02 * scale * Math.sin(a) ** 2;
      const z =
        (master ? 0.045 : 0.015) +
        rz * Math.sqrt(Math.max(0, 1 - (x / rx) ** 2 - ((y - cy) / ry) ** 2)) +
        0.004;
      points.push([x, y, z]);
    }
    parts.push(
      taperedTube(
        points,
        [0.005 * scale, 0.007 * scale, 0.005 * scale],
        master ? 8 : 4,
        master ? 4 : 3,
      ),
    );
  }
  return mergeParts(parts);
}

export function hermitShellGeometry(): BufferGeometry {
  const spiral: PointTuple[] = [];
  for (let i = 0; i <= 60; i++) {
    const t = i / 60;
    const angle = t * Math.PI * 5;
    const radius = 0.018 + t * 0.245;
    spiral.push([
      Math.cos(angle) * radius,
      0.675 + Math.sin(angle) * radius,
      -0.45 - (1 - t) * 0.14,
    ]);
  }
  return mergeParts([
    tint(ellipsoid(0, 0.646, -0.312, 0.323, 0.335, 0.317, 8, 3), "#d9a778"),
    tint(taperedTube(spiral, [0.026, 0.038, 0.048, 0.069], 16, 3), "#eed1a0"),
    tint(
      taperedTube(
        [
          [-0.23, 0.438, -0.385],
          [-0.13, 0.368, -0.45],
          [0.11, 0.385, -0.45],
        ],
        [0.032, 0.039, 0.032],
        2,
        3,
      ),
      "#996942",
    ),
  ]);
}

export function antennaGeometry(): BufferGeometry {
  return mergeParts(
    [-1, 1].map((side) =>
      taperedTube(
        [
          [side * 0.12, 0.78, 0.22],
          [side * 0.19, 0.98, 0.3],
          [side * 0.3, 1.13, 0.39],
          [side * 0.4, 1.16, 0.32],
        ],
        [0.012, 0.011, 0.006, 0.002],
        5,
        3,
      ),
    ),
  );
}

/** A workstation folio with printed ink and a small outcome-colored seal. */
export function folioGeometry(coral = false): BufferGeometry {
  const parts = [
    tint(
      new BoxGeometry(0.38, 0.48, 0.017).rotateX(-Math.PI / 2).translate(0, 0.014, 0),
      coral ? "#f4d5b8" : "#f2e5c5",
    ),
  ];
  for (let line = 0; line < 4; line++) {
    // Printed ink is a surface on the solid paper, not another beveled solid.
    parts.push(
      tint(
        new PlaneGeometry(line === 3 ? 0.12 : 0.25, 0.009)
          .rotateX(-Math.PI / 2)
          .translate(line === 3 ? -0.065 : 0, 0.024, -0.09 + line * 0.045),
        "#73848a",
      ),
    );
  }
  parts.push(
    tint(ellipsoid(0.105, 0.026, 0.135, 0.031, 0.006, 0.031, 4, 2), coral ? "#b84936" : "#bd754c"),
  );
  parts.push(
    tint(
      new BoxGeometry(0.062, 0.067, 0.006)
        .rotateX(-Math.PI / 2 + 0.38)
        .rotateZ(-0.1)
        .translate(0.15, 0.032, -0.205),
      "#fff0cc",
    ),
  );
  return mergeParts(parts);
}

/** Plain off-white rolled carry document: six-sided hollow paper, no seal or markings. */
export function documentGeometry(): BufferGeometry {
  const outer = new CylinderGeometry(0.058, 0.058, 0.4, 6, 1, true);
  const inner = new CylinderGeometry(0.038, 0.038, 0.4, 6, 1, true);
  // Interior paper faces inward. Reverse both winding and normals, never negative scales.
  const index = inner.index!;
  for (let i = 0; i < index.count; i += 3) {
    const first = index.getX(i);
    index.setX(i, index.getX(i + 2));
    index.setX(i + 2, first);
  }
  const normal = inner.getAttribute("normal");
  for (let i = 0; i < normal.count; i++) {
    normal.setXYZ(i, -normal.getX(i), -normal.getY(i), -normal.getZ(i));
  }
  outer.rotateZ(Math.PI / 2).translate(0, 0.058, 0);
  inner.rotateZ(Math.PI / 2).translate(0, 0.058, 0);
  const parts = [tint(outer, "#f2e5c5"), tint(inner, "#dbccad")];
  for (const side of [-1, 1]) {
    parts.push(
      tint(
        new RingGeometry(0.038, 0.058, 6)
          .rotateY((side * Math.PI) / 2)
          .translate(side * 0.2, 0.058, 0),
        "#f2e5c5",
      ),
    );
  }
  return mergeParts(parts);
}
