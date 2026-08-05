#!/usr/bin/env node
/**
 * Install the pinned Pi fork build (pi-fork.json) into this package's node_modules.
 *
 * The packages are installed as `file:` links into the fork checkout, so their own
 * dependencies (pi-agent-core, pi-protocol, ...) resolve inside the fork monorepo —
 * the whole Pi closure comes from the fork build, never from npm. `--no-save` +
 * `--package-lock=false` keep package.json and the lockfile untouched: a plain
 * `npm ci` still works against the published dev deps for editors and quick checks,
 * but tests and typechecks are only authoritative after running this script.
 *
 * Fork source resolution:
 *   - PI_FORK_DIR env var: use an existing local checkout (owner's dev loop). If its
 *     HEAD differs from the pin, a warning is printed and the checkout is used as-is.
 *   - otherwise: clone the pinned repo at the pinned SHA into .pi-fork/checkout
 *     (depth-1 fetch by SHA; GitHub supports this) — the CI path.
 *
 * Flags:
 *   --no-build   skip `npm ci` + `npm run build` in the fork (reuse existing dist)
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const packageRoot = resolve(new URL("..", import.meta.url).pathname);
const pin = JSON.parse(readFileSync(join(packageRoot, "pi-fork.json"), "utf8"));
const skipBuild = process.argv.includes("--no-build");

function run(cmd, args, cwd) {
  console.log(`[setup-pi-fork] ${cmd} ${args.join(" ")}${cwd ? ` (in ${cwd})` : ""}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

let forkDir = process.env.PI_FORK_DIR;
if (forkDir) {
  forkDir = resolve(forkDir);
  if (!existsSync(join(forkDir, "package.json"))) {
    console.error(`[setup-pi-fork] PI_FORK_DIR does not look like a Pi checkout: ${forkDir}`);
    process.exit(1);
  }
  const head = git(["rev-parse", "HEAD"], forkDir);
  if (head !== pin.sha) {
    console.warn(
      `[setup-pi-fork] WARNING: PI_FORK_DIR HEAD ${head.slice(0, 9)} differs from pin ${pin.sha.slice(0, 9)}; using the checkout as-is`,
    );
  }
} else {
  forkDir = join(packageRoot, ".pi-fork", "checkout");
  if (existsSync(join(forkDir, ".git"))) {
    const head = git(["rev-parse", "HEAD"], forkDir);
    if (head !== pin.sha) {
      run("git", ["fetch", "--depth", "1", "origin", pin.sha], forkDir);
      run("git", ["checkout", "--force", pin.sha], forkDir);
    }
  } else {
    mkdirSync(forkDir, { recursive: true });
    run("git", ["init", "--quiet"], forkDir);
    run("git", ["remote", "add", "origin", pin.repo], forkDir);
    run("git", ["fetch", "--depth", "1", "origin", pin.sha], forkDir);
    run("git", ["checkout", "--force", pin.sha], forkDir);
  }
}

if (!skipBuild) {
  // `npm ci` wipes node_modules; only pay that on a fresh checkout so an owner's
  // PI_FORK_DIR working copy is not churned. The build always runs so dist matches
  // the checked-out sources.
  if (!existsSync(join(forkDir, "node_modules"))) {
    run("npm", ["ci"], forkDir);
  }
  run("npm", ["run", "build"], forkDir);
} else {
  console.log("[setup-pi-fork] --no-build: reusing the fork's existing node_modules and dist");
}

// Symlink the packages into node_modules directly instead of `npm install file:`:
// npm's resolver would try to fetch the linked packages' own dependencies (e.g.
// @earendil-works/pi-client) from the registry, where Pi does not publish them —
// the npm tarballs bundle them instead. A plain symlink sidesteps resolution
// entirely: Node follows the link's real path, so the fork packages' imports walk
// up into the fork monorepo's own node_modules (populated by its npm ci) and the
// whole Pi closure stays fork-built.
for (const rel of pin.install) {
  const source = join(forkDir, rel);
  const name = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).name;
  const target = join(packageRoot, "node_modules", name);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(join(target, ".."), { recursive: true });
  symlinkSync(source, target, "dir");
  console.log(`[setup-pi-fork] ${name} -> ${source}`);
}

console.log(
  `[setup-pi-fork] done: ${pin.install.join(", ")} now resolve to the fork at ${pin.sha.slice(0, 9)}`,
);
