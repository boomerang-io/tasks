#!/usr/bin/env node
//
// The entry point for the `kubectl-apply` catalogue task: its revision names the command `kubectl-apply`, which the
// image puts on PATH as a link to this file. A failure goes to stderr and exits non-zero.
import { run } from "../commands/kubectl-apply.js";
import { main } from "../lib/task.js";

await main("cicd/kubectl-apply", run);
