import {
  BufferAttribute,
  BufferGeometry,
  DoubleSide,
  FrontSide,
  Group,
  Mesh,
  MeshStandardMaterial,
  TorusGeometry,
} from "three";
import {
  ModelResources,
  folioGeometry,
  ellipsoid,
  mergeParts,
  roundedBox,
  taperedTube,
  tint,
  triangleCount,
  type PointTuple,
} from "./creature-geometry.ts";

const owners = new WeakMap<Group, ModelResources>();

function prop(name: string) {
  const group = new Group();
  group.name = name;
  group.userData.constructionTriangles = 0;
  const resources = new ModelResources();
  owners.set(group, resources);
  function add(geometry: BufferGeometry, color: number, roughness = 0.8, doubleSide = false): Mesh {
    const material = resources.own(
      new MeshStandardMaterial({
        color,
        roughness,
        vertexColors: true,
        side: doubleSide ? DoubleSide : FrontSide,
      }),
    );
    material.forceSinglePass = true;
    const mesh = new Mesh(resources.own(geometry), material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
    group.userData.constructionTriangles += triangleCount(geometry);
    return mesh;
  }
  return { group, add };
}

/** Disposes only this factory's resources, not arbitrary descendants added by a caller. */
export function disposeProp(group: Group): void {
  const resources = owners.get(group);
  if (!resources) return;
  resources.dispose();
  owners.delete(group);
  group.removeFromParent();
}

function timber(
  from: PointTuple,
  to: PointTuple,
  radius: number,
  shade = "#92714e",
): BufferGeometry {
  const middle: PointTuple = [
    (from[0] + to[0]) / 2 + 0.012,
    (from[1] + to[1]) / 2,
    (from[2] + to[2]) / 2 - 0.013,
  ];
  return tint(taperedTube([from, middle, to], [radius * 1.05, radius * 0.93, radius], 2, 6), shade);
}

function ring(
  x: number,
  y: number,
  z: number,
  radius: number,
  tube: number,
  color: string,
): BufferGeometry {
  return tint(new TorusGeometry(radius, tube, 3, 8).rotateX(Math.PI / 2).translate(x, y, z), color);
}

/** Shared indexed cloth surface; all curvature is genuine vertex displacement. */
function cloth(
  columns: number,
  rows: number,
  sample: (u: number, v: number) => PointTuple,
  striped = false,
): BufferGeometry {
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= columns; column++) {
      const u = column / columns;
      const v = row / rows;
      positions.push(...sample(u, v));
      const navy = striped && (column % 6 === 0 || column % 6 === 1);
      colors.push(navy ? 0.18 : 0.9, navy ? 0.34 : 0.8, navy ? 0.39 : 0.57);
      if (column < columns && row < rows) {
        const a = row * (columns + 1) + column;
        const b = a + columns + 1;
        indices.push(a, a + 1, b, a + 1, b + 1, b);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(positions), 3));
  if (striped) geometry.setAttribute("color", new BufferAttribute(new Float32Array(colors), 3));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

function crabEmblem(): BufferGeometry {
  const pieces = [ellipsoid(0, 0, 0, 0.123, 0.092, 0.009, 8)];
  for (const side of [-1, 1]) {
    pieces.push(ellipsoid(side * 0.047, 0.095, 0, 0.015, 0.022, 0.008, 4, 2));
    pieces.push(
      taperedTube(
        [
          [side * 0.09, 0.037, 0],
          [side * 0.169, 0.082, 0],
          [side * 0.16, 0.16, 0],
        ],
        [0.02, 0.024, 0.004],
        3,
        3,
      ),
    );
    pieces.push(
      taperedTube(
        [
          [side * 0.168, 0.073, 0],
          [side * 0.119, 0.125, 0],
          [side * 0.119, 0.159, 0],
        ],
        [0.022, 0.017, 0.003],
        3,
        3,
      ),
    );
    for (let leg = 0; leg < 3; leg++) {
      pieces.push(
        taperedTube(
          [
            [side * 0.1, 0.003 - leg * 0.024, 0],
            [side * (0.176 - leg * 0.009), -0.019 - leg * 0.024, 0],
            [side * (0.183 - leg * 0.015), -0.074 - leg * 0.021, 0],
          ],
          [0.012, 0.009, 0.002],
          2,
          3,
        ),
      );
    }
  }
  return tint(mergeParts(pieces).rotateX(-0.16).translate(0, 1.48, -0.512), "#eadfba");
}

/** Original navy canvas / lashed driftwood chair. Seat faces +Z; root is on ground. */
export function createChair(): Group {
  const { group, add } = prop("bay-master-driftwood-chair");
  group.userData.seatHeight = 0.75;
  const wood: BufferGeometry[] = [];
  const details: BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    wood.push(timber([side * 0.76, 0.055, 0.67], [side * 0.66, 1.16, 0.55], 0.102));
    wood.push(timber([side * 0.72, 0.055, -0.5], [side * 0.64, 2.01, -0.72], 0.108, "#a48058"));
    wood.push(timber([side * 0.74, 1.11, 0.68], [side * 0.7, 1.16, -0.6], 0.116, "#ac8458"));
    wood.push(timber([side * 0.72, 0.28, 0.57], [side * 0.69, 0.29, -0.53], 0.073, "#805f40"));
    wood.push(timber([side * 0.68, 0.75, 0.61], [side * 0.66, 0.78, -0.58], 0.067));
    // Raised fine grain follows the timber rather than using an image texture.
    details.push(
      tint(
        taperedTube(
          [
            [side * 0.7, 0.2, 0.714],
            [side * 0.674, 0.55, 0.681],
            [side * 0.65, 0.98, 0.631],
          ],
          [0.007, 0.009, 0.005],
          3,
          3,
        ),
        "#64482f",
      ),
    );
    details.push(
      tint(
        taperedTube(
          [
            [side * 0.65, 1.31, -0.532],
            [side * 0.618, 1.65, -0.577],
            [side * 0.625, 1.94, -0.614],
          ],
          [0.005, 0.008, 0.004],
          3,
          3,
        ),
        "#715239",
      ),
    );
    for (let wrap = 0; wrap < 3; wrap++) {
      details.push(
        ring(
          side * 0.66,
          1.55 + wrap * 0.042,
          -0.665,
          0.112,
          0.017,
          wrap === 1 ? "#bea079" : "#344856",
        ),
      );
      details.push(ring(side * 0.725, 0.22 + wrap * 0.039, 0.65, 0.106, 0.014, "#baa07c"));
    }
  }
  wood.push(timber([-0.66, 1.94, -0.709], [0.66, 1.94, -0.709], 0.076));
  wood.push(timber([-0.68, 0.76, 0.55], [0.68, 0.76, 0.55], 0.082));
  wood.push(timber([-0.7, 0.26, 0.62], [0.7, 0.26, 0.62], 0.071));
  wood.push(timber([-0.68, 0.71, -0.55], [0.68, 0.71, -0.55], 0.071));
  const seat = cloth(6, 5, (u, v) => [
    (u - 0.5) * 1.17,
    0.79 - Math.sin(u * Math.PI) * Math.sin(v * Math.PI) * 0.1,
    -0.51 + v * 1.1,
  ]);
  const back = cloth(6, 6, (u, v) => [
    (u - 0.5) * 1.12,
    0.81 + v * 1.12,
    -0.51 - v * 0.2 + Math.sin(u * Math.PI) * Math.sin(v * Math.PI) * 0.069,
  ]);
  add(mergeParts([seat, back]), 0x284a66, 0.95, true).name = "navy-seat-and-back";
  for (const side of [-1, 1]) {
    details.push(
      tint(
        taperedTube(
          [
            [side * 0.539, 0.83, -0.497],
            [side * 0.539, 1.37, -0.585],
            [side * 0.539, 1.9, -0.682],
          ],
          [0.006, 0.006],
          5,
          3,
        ),
        "#cab28a",
      ),
    );
    details.push(
      tint(
        taperedTube(
          [
            [side * 0.556, 0.803, -0.5],
            [side * 0.556, 0.773, 0.05],
            [side * 0.556, 0.803, 0.57],
          ],
          [0.006, 0.006],
          5,
          3,
        ),
        "#cab28a",
      ),
    );
  }
  details.push(crabEmblem());
  add(mergeParts([...wood, ...details]), 0xffffff).name = "chair-frame-lashing-and-crab-emblem";
  return group;
}

/** Original bundled fan broom, bristles on the ground, handle rising along +Y. */
export function createBroom(): Group {
  const { group, add } = prop("bay-original-fan-broom");
  const stick = timber([0, 0.41, 0], [0.065, 1.91, -0.014], 0.047, "#987046");
  const grain = tint(
    taperedTube(
      [
        [0.013, 0.57, 0.047],
        [0.003, 1.1, 0.052],
        [0.054, 1.83, 0.025],
      ],
      [0.005, 0.008, 0.003],
      3,
      3,
    ),
    "#5d452d",
  );
  add(mergeParts([stick, grain]), 0xffffff);
  const straw: BufferGeometry[] = [];
  const strawColors = ["#d5a252", "#e0b264", "#c79444", "#edbf73"];
  // Three layers make a volumetric flared fan, not a planar broom silhouette.
  for (let layer = -1; layer <= 1; layer++) {
    for (let i = 0; i < 12; i++) {
      const x = (i / 11 - 0.5) * 0.48;
      const z = layer * 0.047;
      const bottom = 0.022 + (i % 3) * 0.008 + Math.abs(x) * 0.06;
      straw.push(
        tint(
          taperedTube(
            [
              [x, bottom, z],
              [x * 0.8, 0.17, z * 0.84],
              [x * 0.3, 0.43, z * 0.47],
              [x * 0.16, 0.54, z * 0.35],
            ],
            [0.019, 0.018, 0.015, 0.008],
            2,
            3,
          ),
          strawColors[(i + layer + 4) % 4]!,
        ),
      );
    }
  }
  for (let wrap = 0; wrap < 5; wrap++) {
    straw.push(
      ring(
        0,
        0.405 + wrap * 0.032,
        0,
        0.075 - wrap * 0.006,
        0.018,
        wrap % 2 === 0 ? "#9c7236" : "#b88843",
      ),
    );
  }
  straw.push(tint(ellipsoid(0.073, 0.475, 0.032, 0.037, 0.046, 0.032, 6), "#ac7c39"));
  add(mergeParts(straw), 0xffffff, 0.94).name = "three-layer-straw-fan";
  return group;
}

export function createDocument(coral = false): Group {
  const { group, add } = prop(coral ? "bay-coral-document" : "bay-review-document");
  add(folioGeometry(coral), 0xffffff, 0.94);
  return group;
}

export function createDesk(): Group {
  const { group, add } = prop("bay-driftwood-work-desk");
  const wood: BufferGeometry[] = [];
  for (const x of [-0.51, 0.51]) {
    for (const z of [-0.3, 0.3]) {
      wood.push(timber([x * 1.1, 0.025, z * 1.15], [x, 0.76, z], 0.058));
    }
    wood.push(timber([x, 0.28, -0.32], [x, 0.28, 0.32], 0.042, "#796040"));
  }
  wood.push(timber([-0.55, 0.23, 0], [0.55, 0.23, 0], 0.044));
  for (let plank = 0; plank < 4; plank++) {
    wood.push(
      tint(
        roundedBox(1.31, 0.213, 0.086)
          .rotateX(-Math.PI / 2)
          .translate(0, 0.8, (plank - 1.5) * 0.219),
        plank % 2 ? "#a47c51" : "#b28b5a",
      ),
    );
  }
  const details: BufferGeometry[] = [];
  for (const x of [-0.54, 0.54]) {
    for (const z of [-0.325, 0.325]) {
      details.push(tint(ellipsoid(x, 0.846, z, 0.015, 0.005, 0.015, 4, 2), "#5d5848"));
    }
  }
  details.push(tint(ellipsoid(0.43, 0.9, -0.24, 0.073, 0.065, 0.073, 8), "#293f4a"));
  details.push(
    tint(
      taperedTube(
        [
          [0.43, 0.91, -0.24],
          [0.47, 1.04, -0.26],
          [0.51, 1.19, -0.29],
        ],
        [0.007, 0.008, 0.001],
        3,
        3,
      ),
      "#e4cf9e",
    ),
  );
  details.push(
    tint(ellipsoid(0.493, 1.11, -0.28, 0.025, 0.102, 0.007, 6).rotateZ(-0.05), "#e7dabc"),
  );
  add(mergeParts([...wood, ...details]), 0xffffff);
  return group;
}

/** Suspended striped cloth; callers animate bed.rotation, not its geometry buffers. */
export function createHammock(): { group: Group; bed: Mesh } {
  const { group, add } = prop("bay-hammock-express");
  const wood: BufferGeometry[] = [];
  const ropes: BufferGeometry[] = [];
  for (const side of [-1, 1]) {
    wood.push(timber([side * 1.7, 0.025, -0.52], [side * 1.63, 1.51, 0], 0.061));
    wood.push(timber([side * 1.7, 0.025, 0.52], [side * 1.63, 1.51, 0], 0.061, "#aa8055"));
    wood.push(timber([side * 1.7, 0.055, -0.58], [side * 1.7, 0.055, 0.58], 0.056));
    for (const edge of [-1, 1]) {
      ropes.push(
        tint(
          taperedTube(
            [
              [side * 1.63, 1.38, 0],
              [side * 1.43, 1.22, edge * 0.23],
              [side * 1.14, 1.065, edge * 0.49],
            ],
            [0.013, 0.013],
            3,
            3,
          ),
          "#c5ad7d",
        ),
      );
    }
  }
  add(mergeParts(wood), 0xffffff);
  add(mergeParts(ropes), 0xffffff);
  const canvas = cloth(
    30,
    4,
    (u, v) => [
      (u - 0.5) * 2.29,
      0.31 - Math.sin(u * Math.PI) * 0.4 + Math.sin(v * Math.PI) * -0.055,
      (v - 0.5) * (0.99 - Math.sin(u * Math.PI) * 0.11),
    ],
    true,
  );
  const edges: BufferGeometry[] = [canvas];
  for (const side of [-1, 1]) {
    const points: PointTuple[] = [];
    for (let i = 0; i <= 20; i++) {
      const u = i / 20;
      points.push([
        (u - 0.5) * 2.29,
        0.314 - Math.sin(u * Math.PI) * 0.4,
        side * (0.495 - Math.sin(u * Math.PI) * 0.055),
      ]);
    }
    edges.push(tint(taperedTube(points, [0.016, 0.016], 8, 3), "#cbb586"));
  }
  const bed = add(mergeParts(edges), 0xffffff, 0.97, true);
  bed.name = "hammock-sagging-canvas";
  bed.position.y = 0.755;
  return { group, bed };
}
