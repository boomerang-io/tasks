import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { runTask, tmpDir } from "./helpers.js";

function workspaceWithRepo() {
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "repository"));
  return workspace;
}

test("runs the script in the checkout and reports success", async () => {
  const workspace = workspaceWithRepo();
  const out = await runTask("run-build", { script: "echo built > artifact.txt\npwd" }, { workspace });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.exitCode, "0");
  assert.equal(out.results.succeeded, "true");
  assert.equal(out.results.timedOut, "false");
  assert.equal(fs.readFileSync(path.join(workspace, "repository", "artifact.txt"), "utf8"), "built\n");
  assert.ok(out.stdout.includes(path.join(workspace, "repository")));
});

test("stops at the first failing command and fails the task", async () => {
  const workspace = workspaceWithRepo();
  const out = await runTask("run-build", { script: "false\necho not-reached > after.txt" }, { workspace });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /SCRIPT_FAILED/);
  assert.equal(out.results.exitCode, "1");
  assert.equal(out.results.succeeded, "false");
  assert.ok(!fs.existsSync(path.join(workspace, "repository", "after.txt")));
});

test("with failOnError false a failed script leaves the task green and says so in the results", async () => {
  const out = await runTask("run-build", { script: "exit 7", failOnError: "false" }, { workspace: workspaceWithRepo() });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.exitCode, "7");
  assert.equal(out.results.succeeded, "false");
});

test("a script that runs past its limit is stopped, with what it started", async () => {
  const workspace = workspaceWithRepo();
  const started = Date.now();
  const out = await runTask("run-build", { script: "sleep 30 & wait", timeoutSeconds: "1" }, { workspace });
  assert.ok(Date.now() - started < 15000);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /TIMED_OUT/);
  assert.equal(out.results.exitCode, "124");
  assert.equal(out.results.timedOut, "true");
});

test("env and secretEnv reach the script; the task's own params do not; a secret is masked in the log", async () => {
  const workspace = workspaceWithRepo();
  const out = await runTask(
    "run-build",
    {
      script: 'echo "mode=$MODE token=$NPM_TOKEN"\necho "params=${PARAM_SECRETENV:-none}${PARAM_SCRIPT:+leak} results=${RESULTS_PATH:-none}"',
      env: "# a comment\nMODE=ci\n",
      secretEnv: "NPM_TOKEN=s3cr3t-value",
      logFile: "logs/build.log",
    },
    { workspace },
  );
  assert.equal(out.code, 0, out.stderr);
  assert.ok(out.stdout.includes("mode=ci token=****"));
  assert.ok(!out.stdout.includes("s3cr3t-value"));
  assert.ok(out.stdout.includes("params=none results=none"));
  const log = fs.readFileSync(path.join(workspace, "logs", "build.log"), "utf8");
  assert.ok(log.includes("mode=ci token=****") && !log.includes("s3cr3t-value"));
  assert.equal(out.results.logFile, path.join(workspace, "logs", "build.log"));
});

test("a secret is masked even when the script writes it in pieces", async () => {
  const out = await runTask(
    "run-build",
    { script: "printf 'token is s3cr'; sleep 0.3; printf '3t-value here\\n'; printf 'no newline s3cr'; sleep 0.3; printf '3t-value'", secretEnv: "T=s3cr3t-value" },
    { workspace: workspaceWithRepo() },
  );
  assert.equal(out.code, 0, out.stderr);
  assert.ok(!out.stdout.includes("s3cr3t-value"), out.stdout);
  assert.ok(out.stdout.includes("token is **** here"));
  assert.ok(out.stdout.includes("no newline ****"));
});

test("a missing directory, a missing script and a bad env line are the author's to fix", async () => {
  const noDir = await runTask("run-build", { script: "true", path: "nowhere" });
  assert.match(noDir.stderr, /INVALID_PARAM/);
  const noScript = await runTask("run-build", {}, { workspace: workspaceWithRepo() });
  assert.match(noScript.stderr, /MISSING_PARAM/);
  const badEnv = await runTask("run-build", { script: "true", secretEnv: "not a pair with-secret" }, { workspace: workspaceWithRepo() });
  assert.match(badEnv.stderr, /INVALID_PARAM/);
  assert.ok(!badEnv.stderr.includes("with-secret"));
});
