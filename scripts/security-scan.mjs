// Dependency vulnerability scan and fix.
//
//   node scripts/security-scan.mjs          scan: `npm audit`, one line per advisory, exit 1 when
//                                           anything is left that scripts/security-accepted.json
//                                           does not accept
//   node scripts/security-scan.mjs --fix    scan, then fix what can be fixed without a breaking
//                                           change of a direct dependency:
//                                             1. `npm audit fix` for direct dependencies
//                                             2. an `overrides` entry in package.json for every
//                                                transitive package that has a patched release
//                                                (the lowest safe version at or above the one
//                                                installed), then `npm install`
//                                             3. verify with `npm run typecheck` and `npm run build`;
//                                                if that fails, keep only the overrides that pass
//                                                one at a time
//                                           and scan again. Major upgrades of direct dependencies
//                                           (sst 4, React Router 7) are reported, never applied.
//
// Advisory data comes from `npm audit --json`; version lists from `npm view`. Needs network.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PKG = join(ROOT, "package.json");
const LOCK = join(ROOT, "package-lock.json");
const ACCEPTED = fileURLToPath(new URL("security-accepted.json", import.meta.url));
const fix = process.argv.includes("--fix");

const semver = loadSemver();
const npm = (args, opts = {}) =>
  spawnSync("npm", args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts });
const view = (spec, field) => {
  const r = npm(["view", spec, field, "--json"]);
  return r.status === 0 && r.stdout.trim() ? JSON.parse(r.stdout) : null;
};
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writePkg = (p) => writeFileSync(PKG, JSON.stringify(p, null, 2) + "\n");
const log = (...a) => console.log(...a);

/** `semver` from the project when a dependency pulls it in, otherwise npm's own copy. */
function loadSemver() {
  const req = createRequire(join(ROOT, "package.json"));
  try {
    return req("semver");
  } catch {}
  const prefix = execFileSync("npm", ["prefix", "-g"], { encoding: "utf8" }).trim();
  for (const dir of [join(prefix, "lib", "node_modules", "npm"), join(prefix, "node_modules", "npm")]) {
    try {
      return createRequire(join(dir, "package.json"))("semver");
    } catch {}
  }
  throw new Error("semver not found: `npm install semver --no-save` and run again");
}

// ---------------------------------------------------------------- scan

/** `npm audit --json` as { name → { severity, isDirect, nodes, fixAvailable, advisories[] } }. */
function audit() {
  const r = npm(["audit", "--json"]);
  if (!r.stdout.trim()) throw new Error(`npm audit failed: ${r.stderr}`);
  const out = {};
  for (const [name, v] of Object.entries(JSON.parse(r.stdout).vulnerabilities ?? {})) {
    out[name] = {
      severity: v.severity,
      isDirect: v.isDirect,
      nodes: v.nodes ?? [],
      fixAvailable: v.fixAvailable,
      // Strings in `via` are vulnerable dependencies, not advisories of this package.
      advisories: v.via.filter((x) => typeof x === "object").map((a) => ({ title: a.title, url: a.url, range: a.range, severity: a.severity })),
      through: v.via.filter((x) => typeof x === "string"),
    };
  }
  return out;
}

const RANK = { critical: 4, high: 3, moderate: 2, low: 1, info: 0 };

/** Accepted packages, plus the ones vulnerable only through accepted packages. */
function acceptedSet(vulns, accepted) {
  const set = new Set(accepted.map((a) => a.package));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [n, v] of Object.entries(vulns)) {
      if (!set.has(n) && !v.advisories.length && v.through.length && v.through.every((t) => set.has(t))) set.add(n) && (grew = true);
    }
  }
  return set;
}

function report(vulns, accepted) {
  const names = Object.keys(vulns).sort((a, b) => RANK[vulns[b].severity] - RANK[vulns[a].severity] || a.localeCompare(b));
  if (!names.length) return log("npm audit: no known vulnerabilities.");
  const installed = (n) => vulns[n].nodes.map((p) => safeRead(join(ROOT, p, "package.json"))?.version).filter(Boolean).join(", ");
  const accSet = acceptedSet(vulns, accepted);
  for (const n of names) {
    const v = vulns[n];
    const acc = accSet.has(n) && (accepted.find((a) => a.package === n) ?? { reason: `through ${v.through.join(", ")}` });
    log(`${acc ? "accepted" : v.severity.padEnd(8)}  ${n}@${installed(n) || "?"}${v.isDirect ? "  (direct)" : ""}`);
    for (const a of v.advisories) log(`            - ${a.title}  [${a.range}]  ${a.url}`);
    if (v.through.length) log(`            - via ${v.through.join(", ")}`);
    if (acc) log(`            accepted: ${acc.reason}`);
  }
  const open = names.filter((n) => !accSet.has(n));
  log(`\n${names.length} vulnerable package(s), ${open.length} not accepted.`);
  return open;
}

const safeRead = (p) => {
  try {
    return readJson(p);
  } catch {
    return null;
  }
};

// ---------------------------------------------------------------- fix

/** The lowest release at or above `from` that no advisory range covers, or null. */
function safeVersion(name, from, ranges) {
  const versions = view(name, "versions");
  if (!Array.isArray(versions)) return null;
  return (
    versions
      .filter((v) => semver.valid(v) && !semver.prerelease(v) && (!from || semver.gte(v, from)))
      .sort(semver.compare)
      .find((v) => !ranges.some((r) => semver.satisfies(v, r))) ?? null
  );
}

/** The overrides that would fix the transitive packages in `vulns`, as { name → range }. */
function planOverrides(vulns, accepted) {
  const pkg = readJson(PKG);
  const direct = { ...pkg.dependencies, ...pkg.devDependencies };
  const accSet = acceptedSet(vulns, accepted);
  const plan = {};
  for (const [name, v] of Object.entries(vulns)) {
    if (accSet.has(name)) continue; // consciously left alone
    if (!v.advisories.length) continue; // only vulnerable through its dependencies
    const ranges = v.advisories.map((a) => a.range);
    if (name in direct) {
      // Nested copies of a direct dependency follow the direct one when that one is safe.
      const top = safeRead(join(ROOT, "node_modules", name, "package.json"))?.version;
      const nested = v.nodes.some((p) => p !== `node_modules/${name}`);
      const topSafe = top && !ranges.some((r) => semver.satisfies(top, r));
      if (topSafe && nested) plan[name] = `$${name}`;
      // A vulnerable direct dependency is bumped by hand: the version in package.json is a choice.
      else if (!topSafe) log(`direct dependency ${name}@${top ?? "?"}: patched release ${safeVersion(name, top, ranges) ?? "none"} — bump it in package.json, mind its peers`);
      continue;
    }
    const installed = v.nodes.map((p) => safeRead(join(ROOT, p, "package.json"))?.version).filter(Boolean).sort(semver.compare)[0];
    const to = safeVersion(name, installed, ranges);
    if (to) {
      plan[name] = `^${to}`;
      if (installed && semver.major(to) > semver.major(installed)) log(`note: ${name} ${installed} → ${to} crosses a major version; the verification below covers the build and a render, not every tool path`);
    }
    else log(`no patched release of ${name} (installed ${installed ?? "?"}); fix its dependents instead`);
  }
  return plan;
}

const verify = () =>
  ["typecheck", "build"].every((s) => npm(["run", s], { stdio: "ignore" }).status === 0) &&
  spawnSync(process.execPath, [fileURLToPath(new URL("render-check.mjs", import.meta.url))], { cwd: ROOT, stdio: "ignore" }).status === 0;
const install = () => npm(["install", "--no-fund", "--no-audit"], { stdio: "ignore" }).status === 0;

function applyOverrides(plan) {
  const names = Object.keys(plan);
  if (!names.length) return;
  const backup = { pkg: readFileSync(PKG, "utf8"), lock: existsSync(LOCK) ? readFileSync(LOCK, "utf8") : null };
  const restore = () => {
    writeFileSync(PKG, backup.pkg);
    if (backup.lock) writeFileSync(LOCK, backup.lock);
  };
  const set = (entries) => {
    const pkg = JSON.parse(backup.pkg);
    pkg.overrides = { ...(pkg.overrides ?? {}), ...entries };
    writePkg(pkg);
    return install() && verify();
  };
  log(`\nadding overrides: ${names.map((n) => `${n}@${plan[n]}`).join(", ")}`);
  if (set(plan)) return log("overrides applied; typecheck and build pass.");
  log("typecheck or build failed with all overrides; trying them one at a time");
  const kept = {};
  for (const n of names) {
    if (set({ ...kept, [n]: plan[n] })) kept[n] = plan[n];
    else log(`dropped ${n}@${plan[n]}: breaks typecheck or build`);
  }
  if (!set(kept)) {
    restore();
    install();
    log("no override could be kept; package.json restored");
  } else log(`kept: ${Object.keys(kept).join(", ") || "none"}`);
}

// ---------------------------------------------------------------- main

const accepted = safeRead(ACCEPTED)?.accepted ?? [];
let vulns = audit();
let open = report(vulns, accepted) ?? [];

if (fix && open.length) {
  log("\n--- npm audit fix (direct dependencies, no breaking changes)");
  npm(["audit", "fix", "--no-fund"], { stdio: "ignore" });
  vulns = audit();
  applyOverrides(planOverrides(vulns, accepted));
  log("\n--- after the fix");
  vulns = audit();
  open = report(vulns, accepted) ?? [];
  const majors = open.filter((n) => vulns[n].fixAvailable?.isSemVerMajor).map((n) => `${vulns[n].fixAvailable.name}@${vulns[n].fixAvailable.version}`);
  if (majors.length) log(`\nleft for a manual major upgrade: ${[...new Set(majors)].join(", ")} — or accept them in scripts/security-accepted.json`);
}

process.exitCode = open.length ? 1 : 0;
