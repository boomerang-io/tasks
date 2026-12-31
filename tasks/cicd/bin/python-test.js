#!/usr/bin/env node
//
// The entry point for the `python-test` catalogue task: run-build with python-test's own script
// (lib/presets.js), which a Script param replaces. The image puts it on PATH under this name.
import { run } from "../commands/run-build.js";
import { main } from "../lib/task.js";

await main("cicd/python-test", () => run({ preset: "python-test" }));
