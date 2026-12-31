#!/usr/bin/env node
//
// The entry point for the `copy-image` catalogue task: its revision names the command `copy-image`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/copy-image.js";
import { main } from "../lib/task.js";

await main("cicd/copy-image", run);
