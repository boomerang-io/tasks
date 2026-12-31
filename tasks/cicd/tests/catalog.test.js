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
