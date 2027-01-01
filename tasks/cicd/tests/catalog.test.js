import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { fileURLToPath } from "url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
const files = fs.readdirSync(path.join(ROOT, "catalog")).filter((name) => name.endsWith(".json"));

import { PRESETS, definition } from "../catalog/presets/presets.mjs";

/** The image each command is published in: the Dockerfile whose toolset it needs. */
const IMAGES = { "run-build": "task-cicd-build", scan: "task-cicd-scan", "build-image": "task-cicd-image" };
/** Every release of this package: a revision is pinned to the one it was written against. */
const RELEASES = ["1.0.0"];
const load = (name) => JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", `${name}.json`), "utf8"));
const presetNames = PRESETS.map((preset) => preset.name);

test("every command has a definition of its own name, and every definition a command", () => {
  assert.equal(RELEASES.at(-1), pkg.version, "RELEASES ends with this package's version");
  assert.deepEqual(files.map((name) => name.replace(".json", "")).sort(), Object.keys(pkg.bin).sort());
  for (const name of Object.keys(pkg.bin)) {
    assert.deepEqual(load(name).revisions.at(-1).spec.command, [name]);
    assert.ok(fs.existsSync(path.join(ROOT, pkg.bin[name])), `${pkg.bin[name]} exists`);
  }
});

for (const file of files) {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", file), "utf8"));
  const name = doc.task.name;
  const revision = doc.revisions.at(-1);
  // A preset is its own command in the image, and run-build's code behind it.
  const commandName = presetNames.includes(name) ? "run-build" : revision.spec.command[0];
  const source = ["commands", "lib"].flatMap((dir) => fs.readdirSync(path.join(ROOT, dir)).map((f) => fs.readFileSync(path.join(ROOT, dir, f), "utf8")));
  const command = fs.readFileSync(path.join(ROOT, "commands", `${commandName}.js`), "utf8");

  test(`${name}: the definition matches what the command reads and writes`, () => {
    assert.equal(doc.task.type, "template");
    assert.equal(file, `${name}.json`);
    assert.equal(revision.parentRef, name);
    assert.equal(revision.spec.command.length, 1);
    assert.equal(revision.version, doc.revisions.length, "revisions are numbered from 1 with none missing");
    // A revision is pinned to the image of a release of this package, and the one its command is in.
    const [image, tag] = revision.spec.image.split(":");
    assert.equal(image, `boomerangio/${IMAGES[commandName] ?? "task-cicd"}`);
    assert.ok(RELEASES.includes(tag), `'${tag}' is a release of this package`);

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

test("each build and test preset is run-build under its own command, and matches its generator", () => {
  const runBuild = load("run-build");
  const base = runBuild.revisions.at(-1).spec;
  assert.equal(new Set(PRESETS.map((preset) => preset.displayName)).size, PRESETS.length, "no two presets share a display name");
  for (const preset of PRESETS) {
    const doc = load(preset.name);
    // The file is what `node catalog/presets/presets.mjs` writes: a preset is changed there.
    assert.deepEqual(doc, definition(preset, runBuild), `${preset.name}.json is out of step with presets.mjs`);
    const spec = doc.revisions.at(-1).spec;
    assert.deepEqual(spec.command, [preset.name]);
    assert.match(fs.readFileSync(path.join(ROOT, "bin", `${preset.name}.js`), "utf8"), new RegExp(`run\\(\\{ preset: "${preset.name}" \\}\\)`));
    assert.deepEqual(spec.results, base.results);
    // The script is in the image, not a default the platform has to apply: the param is blank
    // and optional, and every other param is run-build's own, untouched.
    const script = spec.params.find((param) => param.name === "script");
    assert.equal(script.required, false);
    assert.equal(script.defaultValue, "");
    assert.deepEqual(spec.params.filter((param) => param.name !== "script"), base.params.filter((param) => param.name !== "script"));
  }
});

test("each preset's script is valid for the shell that runs it", async () => {
  const { spawnSync } = await import("node:child_process");
  const { presetScript } = await import("../lib/presets.js");
  for (const preset of PRESETS) {
    const check = spawnSync("bash", ["-n"], { input: presetScript(preset.name), encoding: "utf8" });
    assert.equal(check.status, 0, `${preset.name}: ${check.stderr}`);
  }
});

test("only build-image asks Flow for an elevated pod; every other task runs restricted", () => {
  // Flow runs a task pod restricted (uid 2000, no escalation, no capabilities, default seccomp)
  // unless its revision says securityProfile: "elevated". Absent means restricted, so it is
  // written only where it is needed: the rootless builder must unshare and mount.
  for (const file of fs.readdirSync(path.join(ROOT, "catalog")).filter((f) => f.endsWith(".json"))) {
    const doc = JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", file), "utf8"));
    for (const revision of doc.revisions) {
      // build-image's first revision was released without the field and is not edited.
      const expected = doc.task.name === "build-image" && revision.version >= 2 ? "elevated" : undefined;
      assert.equal(revision.spec.securityProfile, expected, `${file} revision ${revision.version}`);
    }
  }
});

test("scan's results fit Flow's limit even when every scanner fails with a long reason", () => {
  // Flow caps a task's results at RESULTS_MAX_BYTES (4096 by default) and measures each with its
  // name and description around the value. The worst case for scan is every scanner not run.
  const declared = JSON.parse(fs.readFileSync(path.join(ROOT, "catalog", "scan.json"), "utf8")).revisions.at(-1).spec.results;
  const db = JSON.stringify({ built: "2026-12-31T06:20:45+00:00", schema: "v6.1.11", checksum: `sha256:${"a".repeat(64)}` });
  const worst = {
    digest: `sha256:${"a".repeat(64)}`,
    components: "123456",
    source: "sbom-cyclonedx",
    imageDigest: `sha256:${"a".repeat(64)}`,
    vexSuppressed: "12345",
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
