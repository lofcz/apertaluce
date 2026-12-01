#!/usr/bin/env node
// One-time interactive bootstrap: the first publish of the package name and the
// trusted publisher that lets .github/workflows/release.yml publish from then on.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO = "lofcz/apertaluce";
const WORKFLOW = "release.yml";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
  return result;
}

if (process.env.NPM_TOKEN || process.env.NODE_AUTH_TOKEN) {
  throw new Error("NPM_TOKEN / NODE_AUTH_TOKEN is set. Clear them and use the interactive npm login.");
}
const version = spawnSync(npm, ["--version"], { encoding: "utf8" }).stdout.trim();
const [major, minor] = version.split(".").map(Number);
if (major < 11 || (major === 11 && minor < 15)) {
  throw new Error("Use npm >=11.15 for npm trust. Run npm install -g npm@latest.");
}

// Releases publish with provenance, which npm accepts only from a public repository.
const visibility = spawnSync("gh", ["repo", "view", REPO, "--json", "visibility", "-q", ".visibility"], { encoding: "utf8" });
if (visibility.status === 0 && visibility.stdout.trim() !== "PUBLIC") {
  if (!process.argv.includes("--make-public")) {
    throw new Error(`${REPO} is ${visibility.stdout.trim().toLowerCase()}. Run this script with --make-public, or make the repository public first.`);
  }
  run("gh", ["repo", "edit", REPO, "--visibility", "public", "--accept-visibility-change-consequences"]);
}

for (const task of ["tsc", "test", "build"]) run(npm, ["run", task]);
run(npm, ["pack", "--dry-run"]);
const identity = spawnSync(npm, ["whoami"], { stdio: "ignore" });
if (identity.status !== 0) run(npm, ["login", "--auth-type=web"]);

const existing = spawnSync(npm, ["view", `${pkg.name}@${pkg.version}`, "version", "--json"], { encoding: "utf8" });
if (existing.status !== 0) {
  // Only a missing package or version permits the first publish. A registry,
  // login or network error stops here instead of being read as "absent".
  if (!`${existing.stdout}${existing.stderr}`.includes("E404")) {
    throw new Error("Could not check the registry. Retry after resolving the npm error.");
  }
  run(npm, ["publish", "--access", "public"]);
}
run(npm, ["trust", "github", pkg.name, "--repo", REPO, "--file", WORKFLOW, "--allow-publish", "--yes"]);
run(npm, ["trust", "list", pkg.name]);
console.info(`Bootstrap complete. Future releases: gh workflow run ${WORKFLOW} -R ${REPO} -f release_type=patch`);
