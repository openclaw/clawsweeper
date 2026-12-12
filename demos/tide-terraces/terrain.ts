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
export const supportHeight = (x: number, z: number) =>
  x > 4.87 && x < 11.2 && Math.abs(z) < 1.36 ? 1.098 : groundY(x, z);
