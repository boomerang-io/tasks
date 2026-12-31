#!/usr/bin/env node
//
// The entry point for the `git-clone` catalogue task: its revision names the command `git-clone`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/git-clone.js";
import { main } from "../lib/task.js";

await main("cicd/git-clone", run);
