import fs from "fs";
import path from "path";

/**
 * What an SBOM built from source does not hold, so that silence is not read as clean.
 *
 * syft reads files; it does not run a build. Where a repository pins its whole dependency tree in
 * a lockfile, the SBOM has all of it. Where it only declares what it asks for, one of two things
 * happens, and a scan that finds nothing in either case has not shown the code is clean:
 *
 * - declared only: the manifest is read as written (a pom.xml, a requirements.txt), so the
 *   dependencies those bring in are missing and their vulnerabilities are not seen;
 * - not read: the manifest is not read at all without its lockfile (a package.json, a
 *   build.gradle), so none of that ecosystem's dependencies are in the SBOM.
 */

/** Files syft reads as declared: the dependencies named, not the tree they resolve to. */
const DECLARED_FILES = [
  [/(^|\/)pom\.xml$/, "maven"],
  [/(^|\/)requirements[^/]*\.txt$/, "pypi"],
  [/(^|\/)(setup\.py|setup\.cfg|pyproject\.toml)$/, "pypi"],
];

/** Manifests syft takes nothing from unless one of these lockfiles is beside or above them. */
const NEEDS_LOCKFILE = [
  { manifest: /^package\.json$/, ecosystem: "npm", locks: ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"] },
  { manifest: /^build\.gradle(\.kts)?$/, ecosystem: "gradle", locks: ["gradle.lockfile"] },
];

const SKIP = new Set(["node_modules", ".git", "vendor", "target", "build", "dist", ".gradle", ".venv", "venv"]);

/** The ecosystems an SBOM holds only as declared, from where syft says each component came from. */
export function declaredOnly(bom) {
  const found = new Set();
  for (const component of Array.isArray(bom?.components) ? bom.components : []) {
    const properties = component.properties ?? [];
    const by = properties.find((p) => p.name === "syft:package:foundBy")?.value;
    if (by === "java-pom-cataloger") found.add("maven");
    for (const property of properties) {
      if (!/^syft:location:\d+:path$/.test(property.name)) continue;
      for (const [pattern, ecosystem] of DECLARED_FILES) {
        if (pattern.test(String(property.value))) found.add(ecosystem);
      }
    }
  }
  return [...found].sort();
}

/**
 * The ecosystems whose manifests are in the checkout with no lockfile beside or above them, so
 * syft read nothing of them: { ecosystems, files }. A workspace member under a root lockfile is
 * covered by it.
 */
export function unreadManifests(scanDir, repoRoot, maxDepth = 4) {
  const ecosystems = new Set();
  const files = [];
  const walk = (dir, depth, inherited) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
    const locked = new Set(inherited);
    for (const rule of NEEDS_LOCKFILE) {
      if (rule.locks.some((lock) => names.has(lock))) locked.add(rule.ecosystem);
    }
    for (const rule of NEEDS_LOCKFILE) {
      if (locked.has(rule.ecosystem)) continue;
      for (const name of names) {
        if (rule.manifest.test(name)) {
          ecosystems.add(rule.ecosystem);
          files.push(path.relative(repoRoot, path.join(dir, name)));
        }
      }
    }
    if (depth >= maxDepth) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP.has(entry.name)) walk(path.join(dir, entry.name), depth + 1, locked);
    }
  };
  // A lockfile above the scanned directory, in the checkout, covers it too.
  const above = new Set();
  for (let dir = path.dirname(scanDir); path.relative(repoRoot, dir) === "" || !path.relative(repoRoot, dir).startsWith(".."); dir = path.dirname(dir)) {
    for (const rule of NEEDS_LOCKFILE) {
      if (rule.locks.some((lock) => fs.existsSync(path.join(dir, lock)))) above.add(rule.ecosystem);
    }
    if (dir === repoRoot || dir === path.dirname(dir)) break;
  }
  walk(scanDir, 0, scanDir === repoRoot ? new Set() : above);
  return { ecosystems: [...ecosystems].sort(), files: files.sort() };
}
