// What the tests share: running a command exactly as the platform does (PARAM_NAMES plus
// PARAM_<NAME>, RESULTS_PATH, a workspace directory) and reading back what it wrote.
import fs from "fs";
import os from "os";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function tmpDir(prefix = "task-cicd-test-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

const envName = (name) => "PARAM_" + name.toUpperCase().replace(/[^A-Za-z0-9_]/g, "_");

/** Runs bin/<command>.js; resolves { code, stdout, stderr, results, workspace }. */
export function runTask(command, params, options = {}) {
  const workspace = options.workspace ?? tmpDir();
  const resultsDir = tmpDir("task-cicd-results-");
  const env = {
    PATH: [options.fakeBin, process.env.PATH].filter(Boolean).join(path.delimiter),
    HOME: tmpDir("task-cicd-home-"),
    WORKSPACE_ROOT: workspace,
    RESULTS_PATH: resultsDir,
    PARAM_NAMES: Object.keys(params).join(","),
    ...Object.fromEntries(Object.entries(params).map(([name, value]) => [envName(name), String(value)])),
    ...(options.env ?? {}),
  };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, "..", "bin", `${command}.js`)], { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      const results = Object.fromEntries(fs.readdirSync(resultsDir).map((name) => [name, fs.readFileSync(path.join(resultsDir, name), "utf8")]));
      resolve({ code, stdout, stderr, results, workspace });
    });
  });
}

/** A directory of stand-in programs: { name: shell script body }. Each can append to $FAKE_LOG. */
export function fakeBin(programs) {
  const dir = tmpDir("task-cicd-bin-");
  for (const [name, body] of Object.entries(programs)) {
    fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  return dir;
}

export function git(cwd, ...args) {
  const out = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (out.status !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout.trim();
}

/**
 * A repository to clone from: main with two commits, a `feature` branch, a `v1` tag on the first
 * commit, and a pull request head (refs/pull/7/head) that is on no branch, as a fork's is.
 */
export function sourceRepo() {
  const dir = tmpDir("task-cicd-src-");
  git(dir, "init", "--quiet", "--initial-branch=main");
  fs.writeFileSync(path.join(dir, "README.md"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "first");
  const first = git(dir, "rev-parse", "HEAD");
  git(dir, "tag", "v1");
  fs.writeFileSync(path.join(dir, "README.md"), "two\n");
  git(dir, "commit", "--quiet", "-am", "second");
  const second = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "--quiet", "-b", "feature");
  fs.writeFileSync(path.join(dir, "feature.txt"), "feature\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "feature");
  const feature = git(dir, "rev-parse", "HEAD");
  git(dir, "checkout", "--quiet", "--detach", first);
  fs.writeFileSync(path.join(dir, "pr.txt"), "pr\n");
  git(dir, "add", ".");
  git(dir, "commit", "--quiet", "-m", "from a fork");
  const pr = git(dir, "rev-parse", "HEAD");
  git(dir, "update-ref", "refs/pull/7/head", pr);
  git(dir, "checkout", "--quiet", "main");
  return { dir, url: `file://${dir}`, first, second, feature, pr };
}
