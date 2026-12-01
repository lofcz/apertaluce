// Puts the demo page together in site/: the page as written in demo/, and the library as built in lib/.
import { execSync } from "node:child_process";
import { cp, readFile, rm, writeFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const out = new URL("site/", root);
await rm(out, { recursive: true, force: true });
await cp(new URL("demo/", root), out, { recursive: true });
await cp(new URL("lib/", root), new URL("lib/", out), { recursive: true, filter: (source) => !source.endsWith(".d.ts") });

const { version } = JSON.parse(await readFile(new URL("package.json", root), "utf8"));
const commit = execSync("git rev-parse HEAD", { cwd: root }).toString().trim();
const page = new URL("index.html", out);
await writeFile(page, (await readFile(page, "utf8")).replaceAll("__VERSION__", version).replaceAll("__COMMIT__", commit).replaceAll("__SHORT__", commit.slice(0, 7)));
// GitHub Pages serves the folder as it is.
await writeFile(new URL(".nojekyll", out), "");
console.log("site/: apertaluce " + version + " at " + commit.slice(0, 7));
