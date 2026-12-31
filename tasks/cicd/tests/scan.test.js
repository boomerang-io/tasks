import assert from "node:assert/strict";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { eolDataFile } from "./eol-fixture.js";
import { fakeBin, runTask, tmpDir } from "./helpers.js";

const SBOM = {
  bomFormat: "CycloneDX",
  components: [
    { type: "library", name: "log4j-core", version: "2.12.4", purl: "pkg:maven/org.apache.logging.log4j/log4j-core@2.12.4" },
    { type: "library", name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0" },
    { type: "library", name: "evil", version: "0.0.1", purl: "pkg:npm/evil@0.0.1" },
  ],
};
const GRYPE = { matches: [{ vulnerability: { id: "CVE-1", severity: "Critical" } }, { vulnerability: { id: "CVE-2", severity: "High" } }, { vulnerability: { id: "CVE-3", severity: "High" } }, { vulnerability: { id: "CVE-4", severity: "Negligible" } }] };
const OSV = {
  results: [
    {
      packages: [
        { package: { name: "evil", version: "0.0.1", ecosystem: "npm" }, vulnerabilities: [{ id: "MAL-2026-1", summary: "malicious" }, { id: "GHSA-x", summary: "other" }] },
        { package: { name: "left-pad", version: "1.3.0", ecosystem: "npm" }, vulnerabilities: [{ id: "GHSA-y" }] },
      ],
    },
  ],
};

/** Stand-ins for the scanners that behave as the real ones do at their edges. */
function scanners(overrides = {}) {
  return fakeBin({
    syft: `echo "syft $@" >> "$FAKE_LOG"
for a in "$@"; do case "$a" in cyclonedx-json=*) printf '%s' '${JSON.stringify(SBOM)}' > "\${a#cyclonedx-json=}";; esac; done`,
    grype: `echo "grype $@" >> "$FAKE_LOG"
if [ "$1" = db ]; then echo '{"schemaVersion":"v6.1.4","from":"https://grype.anchore.io/databases/v6/db.tar.zst?checksum=sha256%3Aabc123","built":"2026-12-30T04:11:02Z","valid":true}'; exit 0; fi
echo '${JSON.stringify(GRYPE)}'`,
    "osv-scanner": `echo "osv-scanner $@" >> "$FAKE_LOG"
while [ $# -gt 0 ]; do if [ "$1" = --output-file ]; then printf '%s' '${JSON.stringify(OSV)}' > "$2"; fi; shift; done
exit 1`,
    ...overrides,
  });
}

function setup() {
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "repository", "services", "api"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "repository", "Dockerfile"), "FROM node:16-alpine\n");
  const osvDir = tmpDir();
  fs.writeFileSync(path.join(osvDir, "provenance.json"), JSON.stringify({ built: "2026-12-31T00:00:00Z", schema: "osv-zip", checksum: "sha256:feed" }));
  const versions = path.join(tmpDir(), "tool-versions");
  fs.writeFileSync(versions, "syft=1 grype=2 osv-scanner=3\n");
  const log = path.join(tmpDir(), "calls.log");
  return {
    workspace,
    log,
    env: { FAKE_LOG: log, EOL_DATA_FILE: eolDataFile(), OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY: osvDir, SCAN_TOOL_VERSIONS_FILE: versions },
  };
}
const read = (workspace, name) => JSON.parse(fs.readFileSync(path.join(workspace, "scan", name), "utf8"));

test("one SBOM, three scanners: files on the workspace and counts in the results", async () => {
  const { workspace, env, log } = setup();
  const out = await runTask("scan", {}, { workspace, env, fakeBin: scanners() });
  assert.equal(out.code, 0, out.stderr);
  const r = out.results;
  assert.equal(r.components, "3");
  assert.equal(r.digest, "sha256:" + crypto.createHash("sha256").update(JSON.stringify(SBOM)).digest("hex"));
  assert.deepEqual([r.vulnCritical, r.vulnHigh, r.vulnMedium, r.vulnLow], ["1", "2", "0", "0"]);
  assert.equal(r.eolMatches, "2"); // log4j 2.12 from the SBOM, node 16 from the Dockerfile
  assert.equal(r.osvVulnerabilities, "3");
  assert.equal(r.malicious, "1");
  assert.equal(r.toolsRan, "syft,grype,eol,osv");
  assert.equal(r.toolsNotRun, "");
  assert.equal(r.toolVersions, "syft=1 grype=2 osv-scanner=3");
  assert.deepEqual(JSON.parse(r.artifactNames), ["sbom.cdx.json", "vulnerabilities.json", "eol.json", "osv.json", "malicious.json"]);
  assert.deepEqual(JSON.parse(r.grypeDb), { built: "2026-12-30T04:11:02Z", schema: "v6.1.4", checksum: "sha256:abc123" });
  assert.equal(JSON.parse(r.eolDb).schema, "1.2.1");
  assert.deepEqual(JSON.parse(r.osvDb), { built: "2026-12-31T00:00:00Z", schema: "osv-zip", checksum: "sha256:feed" });

  assert.deepEqual(read(workspace, "sbom.cdx.json"), SBOM);
  assert.deepEqual(read(workspace, "vulnerabilities.json"), GRYPE);
  assert.deepEqual(read(workspace, "osv.json"), OSV);
  assert.deepEqual(read(workspace, "malicious.json"), [{ package: { name: "evil", version: "0.0.1", ecosystem: "npm" }, vulnerabilities: [{ id: "MAL-2026-1", summary: "malicious" }] }]);
  const eol = read(workspace, "eol.json");
  assert.deepEqual(eol.matches.map((m) => m.Cycle.ProductName).sort(), ["Apache Log4j", "Node.js"]);
  assert.equal(eol.source.name, "endoflife.date");

  const calls = fs.readFileSync(log, "utf8");
  const repo = path.join(workspace, "repository");
  assert.ok(calls.includes(`syft dir:${repo} --base-path ${repo}`));
  assert.ok(calls.includes(`grype sbom:${path.join(workspace, "scan", "sbom.cdx.json")} -o json`));
  assert.ok(calls.includes("--offline-vulnerabilities --no-resolve --format json"));
  // Every result together stays well inside the few kilobytes a task is allowed.
  assert.ok(JSON.stringify(r).length < 2500, `results are ${JSON.stringify(r).length} bytes`);
});

test("a scanner that fails is named as not run: no count, no file, never a zero", async () => {
  const { workspace, env } = setup();
  // What an earlier attempt on the same workspace left behind must not be read as this scan's.
  fs.mkdirSync(path.join(workspace, "scan"));
  fs.writeFileSync(path.join(workspace, "scan", "vulnerabilities.json"), '{"matches":[]}');
  const bin = scanners({
    grype: `echo '[0011] ERROR failed to load vulnerability db: database is corrupt' >&2; exit 1`,
    "osv-scanner": `echo 'could not load offline database for npm' >&2; exit 127`,
  });
  const out = await runTask("scan", {}, { workspace, env, fakeBin: bin });
  assert.equal(out.code, 0, out.stderr);
  const r = out.results;
  assert.deepEqual([r.vulnCritical, r.vulnHigh, r.vulnMedium, r.vulnLow, r.malicious, r.osvVulnerabilities], ["", "", "", "", "", ""]);
  assert.equal(r.eolMatches, "2");
  assert.equal(r.toolsRan, "syft,eol");
  assert.match(r.toolsNotRun, /^grype=.*failed to load vulnerability db.*; osv=.*could not load offline database/);
  assert.deepEqual(JSON.parse(r.artifactNames), ["sbom.cdx.json", "eol.json"]);
  for (const name of ["vulnerabilities.json", "osv.json", "malicious.json"]) {
    assert.ok(!fs.existsSync(path.join(workspace, "scan", name)), `${name} is not written`);
  }
  assert.equal(r.grypeDb, "");
});

test("no end-of-life data in the image is a scanner not run, not zero matches", async () => {
  const { workspace, env } = setup();
  const out = await runTask("scan", { scanners: "eol" }, { workspace, env: { ...env, EOL_DATA_FILE: "/nonexistent/products.json" }, fakeBin: scanners() });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.eolMatches, "");
  assert.match(out.results.toolsNotRun, /^eol=/);
  assert.equal(out.results.toolsRan, "syft");
});

test("osv-scanner's 'no packages' exit is a scan that ran and found nothing", async () => {
  const { workspace, env } = setup();
  const out = await runTask("scan", { scanners: "osv" }, { workspace, env, fakeBin: scanners({ "osv-scanner": "exit 128" }) });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.malicious, "0");
  assert.equal(out.results.toolsRan, "syft,osv");
});

test("a scan is scoped to rootDirectory with paths kept relative to the checkout", async () => {
  const { workspace, env, log } = setup();
  const out = await runTask("scan", { rootDirectory: "/services/api/", outDir: "run/out" }, { workspace, env, fakeBin: scanners() });
  assert.equal(out.code, 0, out.stderr);
  const repo = path.join(workspace, "repository");
  assert.ok(fs.readFileSync(log, "utf8").includes(`syft dir:${path.join(repo, "services", "api")} --base-path ${repo}`));
  assert.ok(fs.existsSync(path.join(workspace, "run", "out", "sbom.cdx.json")));
  assert.equal(out.results.eolMatches, "1"); // the root Dockerfile is outside the scope
  const escape = await runTask("scan", { rootDirectory: "../.." }, { workspace, env, fakeBin: scanners() });
  assert.match(escape.stderr, /NOTHING_TO_SCAN/);
});

test("an SBOM given to the task is scanned without syft", async () => {
  const { workspace, env, log } = setup();
  fs.writeFileSync(path.join(workspace, "stored.cdx.json"), JSON.stringify(SBOM));
  const out = await runTask("scan", { sbom: "stored.cdx.json" }, { workspace, env, fakeBin: scanners() });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.toolsRan, "grype,eol,osv");
  assert.equal(out.results.eolMatches, "1");
  assert.ok(!fs.readFileSync(log, "utf8").includes("syft"));
});

test("the SBOM the last scan wrote can be rescanned in place", async () => {
  const { workspace, env } = setup();
  const first = await runTask("scan", {}, { workspace, env, fakeBin: scanners() });
  assert.equal(first.code, 0, first.stderr);
  // The documented rescan: the same output directory, reading the SBOM that is already in it.
  const again = await runTask("scan", { sbom: "scan/sbom.cdx.json" }, { workspace, env, fakeBin: scanners() });
  assert.equal(again.code, 0, again.stderr);
  assert.equal(again.results.digest, first.results.digest);
  assert.equal(again.results.toolsRan, "grype,eol,osv");
  assert.deepEqual(read(workspace, "sbom.cdx.json"), SBOM);
});

test("an ecosystem osv has no database for is named, not passed over in silence", async () => {
  const { workspace, env } = setup();
  const partial = scanners({
    "osv-scanner": `while [ $# -gt 0 ]; do if [ "$1" = --output-file ]; then printf '%s' '${JSON.stringify(OSV)}' > "$2"; fi; shift; done
echo 'could not load db for CRAN ecosystem: unable to fetch OSV database' >&2
echo 'Error running enricher: could not load db for CRAN ecosystem: unable to fetch' >&2
echo 'could not load db for GitHub Actions ecosystem: unable to fetch' >&2
exit 1`,
  });
  const out = await runTask("scan", { scanners: "osv" }, { workspace, env, fakeBin: partial });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.toolsRan, "syft,osv");
  assert.equal(out.results.malicious, "1");
  assert.equal(out.results.osvSkippedEcosystems, "CRAN,GitHub Actions");
  const whole = await runTask("scan", { scanners: "osv" }, { workspace, env, fakeBin: scanners() });
  assert.equal(whole.results.osvSkippedEcosystems, "");
});

test("failOnMalicious fails the task on a malicious package, and when osv could not say", async () => {
  const { workspace, env } = setup();
  const found = await runTask("scan", { failOnMalicious: "true" }, { workspace, env, fakeBin: scanners() });
  assert.equal(found.code, 1);
  assert.match(found.stderr, /MALICIOUS_PACKAGES_FOUND - 1 /);
  assert.equal(found.results.malicious, "1");
  const clean = await runTask("scan", { failOnMalicious: "true" }, { workspace, env, fakeBin: scanners({ "osv-scanner": "exit 128" }) });
  assert.equal(clean.code, 0, clean.stderr);
  const blind = await runTask("scan", { failOnMalicious: "true" }, { workspace, env, fakeBin: scanners({ "osv-scanner": "exit 127" }) });
  assert.match(blind.stderr, /SCAN_INCOMPLETE/);
  // failOn alone is about grype's severities: a malicious package does not trip it.
  const severityOnly = await runTask("scan", { failOn: "critical" }, { workspace, env, fakeBin: scanners({ grype: `echo '{"matches":[]}'` }) });
  assert.equal(severityOnly.code, 0, severityOnly.stderr);
});

test("dependencies read as declared, and manifests not read at all, are named in the results", async () => {
  const { workspace, env } = setup();
  const repo = path.join(workspace, "repository");
  // A workspace member under a root lockfile is covered; a package.json with none anywhere is not.
  fs.mkdirSync(path.join(repo, "web", "packages", "ui"), { recursive: true });
  fs.writeFileSync(path.join(repo, "web", "package.json"), "{}");
  fs.writeFileSync(path.join(repo, "web", "pnpm-lock.yaml"), "");
  fs.writeFileSync(path.join(repo, "web", "packages", "ui", "package.json"), "{}");
  fs.mkdirSync(path.join(repo, "tools", "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tools", "package.json"), "{}");
  fs.writeFileSync(path.join(repo, "tools", "node_modules", "x", "package.json"), "{}");
  fs.writeFileSync(path.join(repo, "services", "api", "build.gradle.kts"), "");
  const loc = (file, by) => [{ name: "syft:package:foundBy", value: by }, { name: "syft:location:0:path", value: file }];
  const sbom = {
    bomFormat: "CycloneDX",
    components: [
      { type: "library", name: "log4j-core", version: "2.14.1", purl: "pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1", properties: loc("/java/pom.xml", "java-pom-cataloger") },
      { type: "library", name: "requests", version: "2.19.0", purl: "pkg:pypi/requests@2.19.0", properties: loc("/py/requirements-dev.txt", "python-package-cataloger") },
      { type: "library", name: "flask", version: "3.0.0", purl: "pkg:pypi/flask@3.0.0", properties: loc("/py2/poetry.lock", "python-package-cataloger") },
      { type: "library", name: "lodash", version: "4.17.15", purl: "pkg:npm/lodash@4.17.15", properties: loc("/web/pnpm-lock.yaml", "javascript-lock-cataloger") },
    ],
  };
  const syft = `for a in "$@"; do case "$a" in cyclonedx-json=*) printf '%s' '${JSON.stringify(sbom)}' > "\${a#cyclonedx-json=}";; esac; done`;
  const out = await runTask("scan", { scanners: "grype" }, { workspace, env, fakeBin: scanners({ syft }) });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.declaredOnly, "maven,pypi");
  assert.equal(out.results.unreadManifests, "gradle,npm");
  assert.match(out.stdout, /No lockfile for services\/api\/build\.gradle\.kts, tools\/package\.json:/);
  assert.match(out.stdout, /maven, pypi dependencies were read as declared/);

  // Scoped to the workspace member: the lockfile above it, in the checkout, still covers it.
  const scoped = await runTask("scan", { scanners: "grype", rootDirectory: "web/packages/ui" }, { workspace, env, fakeBin: scanners({ syft }) });
  assert.equal(scoped.results.unreadManifests, "");

  // Everything locked: both are empty, which is what lets a clean scan mean clean.
  const locked = await runTask("scan", { scanners: "grype", rootDirectory: "web" }, { workspace, env, fakeBin: scanners() });
  assert.equal(locked.results.declaredOnly, "");
  assert.equal(locked.results.unreadManifests, "");
});

test("osv-scanner is given the Go standard library's version in the form it can compare", async () => {
  const { workspace, env } = setup();
  const goSbom = {
    bomFormat: "CycloneDX",
    components: [
      { type: "library", name: "stdlib", version: "go1.27.5", purl: "pkg:golang/stdlib@go1.27.5" },
      { type: "library", name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0" },
      { type: "file", name: "/usr/bin/app" },
    ],
  };
  fs.writeFileSync(path.join(workspace, "go.cdx.json"), JSON.stringify(goSbom));
  const seen = path.join(tmpDir(), "osv-input.json");
  const osv = `while [ $# -gt 0 ]; do if [ "$1" = -L ]; then cp "$2" "${seen}"; echo "NAME $(basename "$2")" >> "$FAKE_LOG"; fi; shift; done; exit 128`;
  const out = await runTask("scan", { sbom: "go.cdx.json", scanners: "osv" }, { workspace, env, fakeBin: scanners({ "osv-scanner": osv }) });
  assert.equal(out.code, 0, out.stderr);
  const given = JSON.parse(fs.readFileSync(seen, "utf8"));
  // Both the version field and the package URL, whichever osv-scanner reads.
  assert.deepEqual(given.components.map((c) => [c.version, c.purl]), [["1.27.5", "pkg:golang/stdlib@1.27.5"], ["1.3.0", "pkg:npm/left-pad@1.3.0"], [undefined, undefined]]);
  assert.match(fs.readFileSync(env.FAKE_LOG, "utf8"), /NAME sbom\.cdx\.json/);
  // The SBOM on the workspace is as it was given: only osv-scanner's copy differs.
  assert.deepEqual(read(workspace, "sbom.cdx.json"), goSbom);
  // File entries are not counted as components.
  assert.equal(out.results.components, "2");
});

test("nothing to scan fails the task", async () => {
  const { env } = setup();
  const none = await runTask("scan", {}, { env, fakeBin: scanners() });
  assert.equal(none.code, 1);
  assert.match(none.stderr, /NOTHING_TO_SCAN/);
  const { workspace } = setup();
  const broken = await runTask("scan", {}, { workspace, env, fakeBin: scanners({ syft: "echo 'cannot read' >&2; exit 1" }) });
  assert.match(broken.stderr, /SBOM_FAILED/);
});

test("failOn fails the task at or above a severity, after the results are written", async () => {
  const { workspace, env } = setup();
  const high = await runTask("scan", { failOn: "high" }, { workspace, env, fakeBin: scanners() });
  assert.equal(high.code, 1);
  assert.match(high.stderr, /VULNERABILITIES_FOUND - 3 /);
  assert.equal(high.results.vulnHigh, "2");
  const clean = await runTask("scan", { failOn: "critical" }, { workspace, env, fakeBin: scanners({ grype: `echo '{"matches":[]}'` }) });
  assert.equal(clean.code, 0, clean.stderr);
  const blind = await runTask("scan", { failOn: "low" }, { workspace, env, fakeBin: scanners({ grype: "exit 1" }) });
  assert.match(blind.stderr, /SCAN_INCOMPLETE/);
});
