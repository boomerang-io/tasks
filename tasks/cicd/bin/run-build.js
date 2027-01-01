#!/usr/bin/env node
//
// The entry point for the `run-build` catalogue task: its revision names the command `run-build`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/run-build.js";
import { main } from "../lib/task.js";

await main("cicd/run-build", run);
