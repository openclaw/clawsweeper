export const coast = (a) =>
  1 + 0.06 * Math.sin(3 * a + 0.35) + 0.055 * Math.cos(5 * a) + 0.03 * Math.sin(8 * a + 0.8);
export const rpos = (x, z) => {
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
// Shared by the scene roots, worker gait solver and contact forecasts.
export const groundY = (x: number, z: number) => Math.max(0.13, ground(x, z));
export const pier = {
  x: 7.85,
  z: 0,
  width: 6.5,
  depth: 2.7,
  y: 1.02,
  spacing: 0.24,
  boardWidth: 0.227,
  thickness: 0.155,
};
const first = pier.x - pier.width / 2 + (pier.spacing - pier.boardWidth) / 2;
const last = first + (Math.ceil(pier.width / pier.spacing) - 1) * pier.spacing + pier.boardWidth;
export const supportHeight = (x: number, z: number) =>
  x >= first && x <= last && Math.abs(z - pier.z) <= pier.depth / 2
    ? pier.y + pier.thickness / 2
    : groundY(x, z);
