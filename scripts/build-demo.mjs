// Puts the demo page together in site/: the page as written in demo/, the library as built in
// lib/, and the editor a copy is changed in (demo/editor, with its own packages) as one file.
import { execSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const out = new URL("site/", root);
const editor = new URL("demo/editor/", root);
const editorPath = fileURLToPath(editor).replace(/[\\/]$/, "");
await rm(out, { recursive: true, force: true });
await cp(new URL("demo/", root), out, { recursive: true, filter: (source) => !source.startsWith(editorPath) });
await cp(new URL("lib/", root), new URL("lib/", out), { recursive: true, filter: (source) => !source.endsWith(".d.ts") });

// The editor's packages are the page's alone: the library has none, and its package.json stays so.
if (!existsSync(new URL("node_modules/esbuild/", editor))) execSync("npm ci --no-audit --no-fund", { cwd: editor, stdio: "inherit" });
const esbuild = await import(new URL("node_modules/esbuild/lib/main.js", editor).href);
const made = await (esbuild.build ?? esbuild.default.build)({
  absWorkingDir: editorPath,
  entryPoints: ["editor.js"],
  outfile: fileURLToPath(new URL("editor.js", out)),
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  metafile: true,
});
const editorBytes = Object.values(made.metafile.outputs)[0].bytes;

const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const commit = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
const page = new URL("index.html", out);
await writeFile(page, (await readFile(page, "utf8")).replaceAll("__VERSION__", version).replaceAll("__COMMIT__", commit).replaceAll("__SHORT__", commit.slice(0, 7)));
// GitHub Pages serves the folder as it is.
await writeFile(new URL(".nojekyll", out), "");
console.log("site/: apertaluce " + version + " at " + commit.slice(0, 7) + ", editor " + Math.round(editorBytes / 1024) + " kB");
