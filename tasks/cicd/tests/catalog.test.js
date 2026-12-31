import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { fileURLToPath } from "url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const files = fs.readdirSync(path.join(ROOT, "catalog")).filter((name) => name.endsWith(".json"));

/** The image each command is published in: the Dockerfile whose toolset it needs. */
const IMAGES = { "run-build": "task-cicd-build", scan: "task-cicd-scan" };

test("every command has a catalogue definition, and every definition a command", () => {
  assert.deepEqual(files.map((name) => name.replace(".json", "")).sort(), Object.keys(pkg.bin).sort());
});

for (const file of files) {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", file), "utf8"));
  const name = doc.task.name;
  const source = ["commands", "lib"].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir)).map((f) => fs.readFileSync(path.join(ROOT, dir, f), "utf8")));
  const command = fs.readFileSync(path.join(ROOT, "commands", `${name}.js`), "utf8");

  test(`${name}: the definition matches what the command reads and writes`, () => {
    assert.equal(doc.task.type, "template");
    const revision = doc.revisions.at(-1);
    assert.equal(revision.parentRef, name);
    assert.deepEqual(revision.spec.command, [name]);
    // The newest revision is pinned to the image this package version publishes.
    assert.equal(revision.spec.image, `boomerangio/${IMAGES[name] ?? "task-cicd"}:${pkg.version}`);

    const params = revision.spec.params.map((param) => param.name);
    assert.equal(new Set(params).size, params.length, "no param is declared twice");
    for (const param of params) {
      assert.ok(
        source.some((text) => new RegExp(`input\\.${param}\\b|\`\\$\\{param\\}`).test(text)) || new RegExp(`["'\`]${param}["'\`]`).test(command),
        `param '${param}' is read by the command`,
      );
    }
    // Every declared result is one the command sets.
    const declared = revision.spec.results.map((result) => result.name);
    assert.equal(new Set(declared).size, declared.length, "no result is declared twice");
    for (const result of declared) {
      assert.ok(new RegExp(`\\b${result}\\b`).test(command), `result '${result}' is set by the command`);
    }
  });
}

test("scan's results fit Flow's limit even when every scanner fails with a long reason", () => {
  // Flow caps a task's results at RESULTS_MAX_BYTES (4096 by default) and measures each with its
  // name and description around the value. The worst case for scan is every scanner not run.
  const declared = JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", "scan.json"), "utf8")).revisions.at(-1).spec.results;
  const db = JSON.stringify({ built: "2026-12-31T06:20:45+00:00", schema: "v6.1.11", checksum: `sha256:${"a".repeat(64)}` });
  const worst = {
    digest: `sha256:${"a".repeat(64)}`,
    components: "123456",
    declaredOnly: "maven,pypi",
    unreadManifests: "gradle,npm",
    vulnCritical: "12345",
    vulnHigh: "12345",
    vulnMedium: "12345",
    vulnLow: "12345",
    eolMatches: "1234",
    eolChecked: "12345",
    osvVulnerabilities: "123456",
    osvSkippedEcosystems: "Alpine,Debian,Ubuntu,CRAN,Hackage,SwiftURL,ConanCenter",
    malicious: "1234",
    toolsRan: "syft,grype,eol,osv",
    toolsNotRun: ["grype", "eol", "osv"].map((tool) => `${tool}=${"x".repeat(120)}`).join("; "),
    toolVersions: "syft=1.58.0 grype=0.124.0 osv-scanner=2.8.1",
    artifactNames: JSON.stringify(["sbom.cdx.json", "vulnerabilities.json", "eol.json", "osv.json", "malicious.json"]),
    outDir: "/workspace/some/longer/path/to/the/run/output/directory",
    grypeDb: db,
    eolDb: db,
    osvDb: db,
  };
  assert.deepEqual(Object.keys(worst).sort(), declared.map((r) => r.name).sort(), "the worst case covers every declared result");
  const bytes = declared.reduce((sum, r) => sum + JSON.stringify({ name: r.name, description: r.description, value: worst[r.name] }).length + 1, 0);
  assert.ok(bytes <= 3600, `scan's results could reach ${bytes} bytes of a 4096-byte limit`);
});
