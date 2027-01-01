#!/usr/bin/env node
//
// The entry point for the `scan` catalogue task: its revision names the command `scan`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/scan.js";
import { main } from "../lib/task.js";

await main("cicd/scan", run);
