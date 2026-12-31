#!/usr/bin/env node
//
// The entry point for the `build-image` catalogue task: its revision names the command `build-image`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/build-image.js";
import { main } from "../lib/task.js";

await main("cicd/build-image", run);
