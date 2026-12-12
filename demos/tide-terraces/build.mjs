// npm ci && npm run build → dist/OpenClaw-Bay.html. Players need only a browser.
import { build } from "esbuild";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
process.chdir(fileURLToPath(new URL(".", import.meta.url)));
const text = (file) => readFile(file, "utf8");
const { outputFiles } = await build({
  absWorkingDir: process.cwd(),
  entryPoints: ["bay.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  write: false,
});
const art = {};
for (const name of ["sand", "wood", "stone", "thatch"])
  art[name] = JSON.parse(await text("art/" + name + ".webp.json"));
const observations = JSON.parse(await text("harbor-observations.json"));
const data = "window.A=" + JSON.stringify(art) + ";window.D=" + JSON.stringify(observations) + ";";
const inline = (s) => s.replaceAll("</script", "<\\/script");
const html = (await text("template.html"))
  .replace("/*DATA*/", () => inline(data))
  .replace("/*APP*/", () => inline(outputFiles[0].text));
await mkdir("dist", { recursive: true });
await writeFile(
  "dist/OpenClaw-Bay.html",
  html + "\n<!-- " + (await text("Threejs-LICENSE.txt")) + " -->",
);
