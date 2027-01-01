#!/usr/bin/env node
// Writes the per-language build and test definitions: catalogue tasks that are `run-build` with
// a script of their own, so a workflow author picks "Maven Build" and does not write one. Each is
// a command of its own name in task-cicd-build, which runs run-build with the script that
// lib/presets.js holds for it; the definition's Script param is blank, and a value replaces it.
//
//   node catalog/presets/presets.mjs        rewrites catalog/<name>.json for each preset below
//
// Each is run-build's newest revision with a display name, a description and its own command.
// tests/catalog.test.js fails when a file here no longer matches what this would write.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const CATALOG = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The task-cicd release these definitions were written against. A later one is a new revision. */
const VERSION = "1.0.0";
const DATE = { $date: "2027-01-01T00:00:00Z" };

import { PRESETS } from "../../lib/presets.js";

export { PRESETS };

/** The definition of one preset, from run-build's newest revision. */
export function definition(preset, runBuild) {
  const base = structuredClone(runBuild.revisions.at(-1));
  const params = base.spec.params.map((param) =>
    param.name === "script"
      ? { ...param, required: false, defaultValue: "", helpertext: "Blank runs this task's own script, which the log prints. A value here is run in its place, for a project that builds another way" }
      : param,
  );
  return {
    task: { ...structuredClone(runBuild.task), name: preset.name, creationDate: DATE },
    revisions: [
      {
        ...base,
        displayName: preset.displayName,
        description: `${preset.description} This is Run Build with a script of its own: every other setting, and every result, is Run Build's.`,
        icon: preset.icon,
        version: 1,
        changelog: { reason: "First revision", date: DATE },
        // Pinned to the image of the release that introduced the preset, not to run-build's.
        spec: { ...base.spec, image: `boomerangio/task-cicd-build:${VERSION}`, command: [preset.name], params },
        parentRef: preset.name,
      },
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runBuild = JSON.parse(fs.readFileSync(path.join(CATALOG, "run-build.json"), "utf8"));
  for (const preset of PRESETS) {
    fs.writeFileSync(path.join(CATALOG, `${preset.name}.json`), JSON.stringify(definition(preset, runBuild), null, 2) + "\n");
    console.log(preset.name);
  }
}
