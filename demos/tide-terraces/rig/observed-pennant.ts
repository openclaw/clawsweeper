import { BufferGeometry, Color, Float32BufferAttribute } from "three";

// Exact existing READY geometry, extracted without changing its public semantics.
export function observedPennantGeometry(): BufferGeometry {
  const positions: number[] = [],
    colors: number[] = [];
  function quad(
    x: number,
    y: number,
    width: number,
    height: number,
    z: number,
    color: number,
  ): void {
    const c = new Color(color);
    positions.push(
      x,
      y,
      z,
      x + width,
      y,
      z,
      x + width,
      y + height,
      z,
      x,
      y,
      z,
      x + width,
      y + height,
      z,
      x,
      y + height,
      z,
    );
    for (let i = 0; i < 6; i++) colors.push(c.r, c.g, c.b);
  }
  quad(0, 0, 1.45, 0.48, 0, 0xf6dc94);
  const letters = [
    ["110", "101", "110", "101", "101"], // R
    ["111", "100", "110", "100", "111"], // E
    ["010", "101", "111", "101", "101"], // A
    ["110", "101", "101", "101", "110"], // D
    ["101", "101", "010", "010", "010"], // Y
  ];
  letters.forEach((rows, letter) =>
    rows.forEach((row, y) => {
      for (let x = 0; x < 3; x++)
        if (row[x] === "1")
          quad(
            0.08 + (letter * 4 + x) * 0.068,
            0.075 + (4 - y) * 0.068,
            0.06,
            0.06,
            0.003,
            0x233f4a,
          );
    }),
  );
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.computeVertexNormals();
  return geometry;
}
