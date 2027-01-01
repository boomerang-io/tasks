#!/usr/bin/env node
//
// The entry point for the `go-build` catalogue task: run-build with go-build's own script
// (lib/presets.js), which a Script param replaces. The image puts it on PATH under this name.
import { run } from "../commands/run-build.js";
import { main } from "../lib/task.js";

await main("cicd/go-build", () => run({ preset: "go-build" }));
