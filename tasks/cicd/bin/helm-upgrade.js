#!/usr/bin/env node
//
// The entry point for the `helm-upgrade` catalogue task: its revision names the command `helm-upgrade`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/helm-upgrade.js";
import { main } from "../lib/task.js";

await main("cicd/helm-upgrade", run);
