import assert from "node:assert/strict";
import fs from "fs";
import http from "http";
import path from "path";
import { spawn, spawnSync } from "child_process";
import { test } from "node:test";
import { fakeBin, git, runTask, sourceRepo, tmpDir } from "./helpers.js";

const repo = sourceRepo();

test("clones the default branch, on that branch", async () => {
  const out = await runTask("git-clone", { url: repo.url });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.commit, repo.second);
  assert.equal(out.results.commitShort, repo.second.slice(0, 7));
  assert.equal(out.results.branch, "main");
  assert.equal(out.results.path, path.join(out.workspace, "repository"));
  assert.equal(fs.readFileSync(path.join(out.results.path, "README.md"), "utf8"), "two\n");
  assert.match(out.results.commitDate, /^\d{4}-\d\d-\d\dT/);
  // depth 1 by default
  assert.equal(git(out.results.path, "rev-list", "--count", "HEAD"), "1");
});

test("checks out a named branch", async () => {
  const out = await runTask("git-clone", { url: repo.url, ref: "feature", path: "src" });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.commit, repo.feature);
  assert.equal(out.results.branch, "feature");
  assert.ok(fs.existsSync(path.join(out.workspace, "src", "feature.txt")));
});

test("checks out a tag, detached", async () => {
  const out = await runTask("git-clone", { url: repo.url, ref: "v1" });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.commit, repo.first);
  assert.equal(out.results.branch, "");
});

test("checks out a commit the remote will not serve by id, by fetching history", async () => {
  // A file:// remote refuses a bare commit id unless configured to, as some git servers do.
  const out = await runTask("git-clone", { url: repo.url, ref: repo.first });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.commit, repo.first);
  assert.equal(out.results.branch, "");
});

test("an abbreviated commit id is found in the branches' history", async () => {
  const out = await runTask("git-clone", { url: repo.url, ref: repo.first.slice(0, 8) });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.commit, repo.first);
});

test("a ref that does not exist fails the task; it never falls back to the default branch", async () => {
  const out = await runTask("git-clone", { url: repo.url, ref: "no-such-branch" });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /REF_NOT_FOUND/);
  const missing = await runTask("git-clone", { url: repo.url, ref: "0123456789abcdef0123456789abcdef01234567" });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /REF_NOT_FOUND/);
});

test("a pull request head is fetched, and its commit can be the ref", async () => {
  const out = await runTask("git-clone", { url: repo.url, pullRequest: "7", ref: repo.pr });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.pullRequestCommit, repo.pr);
  assert.equal(out.results.commit, repo.pr);
  assert.equal(git(out.results.path, "rev-parse", "refs/pull/7/head"), repo.pr);
  // With no ref, the pull request's head is what is checked out.
  const head = await runTask("git-clone", { url: repo.url, pullRequest: "7" });
  assert.equal(head.code, 0, head.stderr);
  assert.equal(head.results.commit, repo.pr);
  assert.equal(head.results.branch, "");
  const missing = await runTask("git-clone", { url: repo.url, pullRequest: "99" });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /REF_NOT_FOUND/);
});

test("depth 0 is a full clone", async () => {
  const out = await runTask("git-clone", { url: repo.url, depth: "0" });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(git(out.results.path, "rev-list", "--count", "HEAD"), "2");
});

test("a destination that is not empty is refused unless clean is set", async () => {
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "repository"));
  fs.writeFileSync(path.join(workspace, "repository", "left-over"), "x");
  const refused = await runTask("git-clone", { url: repo.url }, { workspace });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /DESTINATION_NOT_EMPTY/);
  const cleaned = await runTask("git-clone", { url: repo.url, clean: "true" }, { workspace });
  assert.equal(cleaned.code, 0, cleaned.stderr);
  assert.ok(!fs.existsSync(path.join(workspace, "repository", "left-over")));
});

test("clean empties only a directory inside the workspace, never the workspace itself or elsewhere", async () => {
  const workspace = tmpDir();
  fs.writeFileSync(path.join(workspace, "another-tasks-file"), "x");
  const root = await runTask("git-clone", { url: repo.url, path: ".", clean: "true" }, { workspace });
  assert.equal(root.code, 1);
  assert.match(root.stderr, /INVALID_PARAM.*inside the workspace/);
  assert.ok(fs.existsSync(path.join(workspace, "another-tasks-file")));

  const elsewhere = tmpDir();
  fs.writeFileSync(path.join(elsewhere, "keep"), "x");
  const outside = await runTask("git-clone", { url: repo.url, path: elsewhere, clean: "true" }, { workspace });
  assert.match(outside.stderr, /INVALID_PARAM.*inside the workspace/);
  assert.ok(fs.existsSync(path.join(elsewhere, "keep")));
});

test("a url that carries credentials or looks like an option is refused", async () => {
  for (const url of ["https://user:secret@example.com/a/b.git", "--upload-pack=touch /tmp/x", "ext::sh -c id"]) {
    const out = await runTask("git-clone", { url });
    assert.equal(out.code, 1);
    assert.match(out.stderr, /INVALID_PARAM/);
    assert.ok(!out.stderr.includes("secret"));
  }
  const ref = await runTask("git-clone", { url: repo.url, ref: "--upload-pack=x" });
  assert.match(ref.stderr, /INVALID_PARAM/);
});

/**
 * A git smart-HTTP server that answers only Basic credentials, as GitHub's git endpoint does for
 * an installation token: `Authorization: Bearer <token>` gets 401 there, which is the bug this
 * task exists to keep out of every workflow.
 */
function gitHttpServer(root, expected) {
  const backend = path.join(spawnSync("git", ["--exec-path"], { encoding: "utf8" }).stdout.trim(), "git-http-backend");
  const seen = [];
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization ?? "";
    seen.push(auth);
    if (auth !== expected) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="git"' });
      res.end("invalid credentials");
      return;
    }
    const url = new URL(req.url, "http://localhost");
    const cgi = spawn(backend, [], {
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: req.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        CONTENT_LENGTH: req.headers["content-length"] ?? "",
        HTTP_CONTENT_ENCODING: req.headers["content-encoding"] ?? "",
        GIT_PROTOCOL: req.headers["git-protocol"] ?? "",
        REMOTE_ADDR: "127.0.0.1",
      },
    });
    req.pipe(cgi.stdin);
    let buffer = Buffer.alloc(0);
    let headersDone = false;
    cgi.stdout.on("data", (chunk) => {
      if (headersDone) return res.write(chunk);
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      const headers = {};
      let status = 200;
      for (const line of buffer.subarray(0, end).toString().split("\r\n")) {
        const at = line.indexOf(":");
        const name = line.slice(0, at);
        const value = line.slice(at + 1).trim();
        if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
        else headers[name] = value;
      }
      res.writeHead(status, headers);
      res.write(buffer.subarray(end + 4));
      headersDone = true;
    });
    cgi.on("close", () => res.end());
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, seen, port: server.address().port })));
}

test("a token is sent as Basic x-access-token:<token>, and is nowhere in the checkout", async () => {
  const token = "ghs_installationToken123";
  const expected = "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
  const { server, seen, port } = await gitHttpServer(path.dirname(repo.dir), expected);
  try {
    const url = `http://127.0.0.1:${port}/${path.basename(repo.dir)}/.git`;

    // The test server has no TLS. Without the opt-in, a token is never sent over plain http.
    const refused = await runTask("git-clone", { url, token });
    assert.equal(refused.code, 1);
    assert.match(refused.stderr, /INVALID_PARAM.*unencrypted/);
    assert.equal(seen.length, 0, "nothing was sent");

    const out = await runTask("git-clone", { url, token, ref: "feature", allowHttpToken: "true" });
    assert.equal(out.code, 0, out.stderr);
    assert.equal(out.results.commit, repo.feature);
    assert.ok(seen.includes(expected), "the server saw the Basic credential");
    assert.ok(!seen.some((header) => header.startsWith("Bearer")), "never a Bearer header");

    const config = fs.readFileSync(path.join(out.results.path, ".git", "config"), "utf8");
    assert.ok(!config.includes(token) && !config.includes("x-access-token"), "nothing in .git/config");
    assert.ok(!(out.stdout + out.stderr).includes(token), "nothing in the log");
    assert.equal(git(out.results.path, "remote", "get-url", "origin"), url);

    const anonymous = await runTask("git-clone", { url });
    assert.equal(anonymous.code, 1);
    assert.match(anonymous.stderr, /CLONE_FAILED/);

    const wrong = await runTask("git-clone", { url, token: "not-the-token", allowHttpToken: "true" });
    assert.equal(wrong.code, 1);
    assert.ok(!(wrong.stdout + wrong.stderr).includes("not-the-token"));
  } finally {
    server.close();
  }
});

test("a token is for https: an ssh url takes a key", async () => {
  const out = await runTask("git-clone", { url: "git@example.com:team/app.git", token: "t0ken-value" });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /INVALID_PARAM/);
});

test("an ssh key reaches ssh as a private file, with the host key pinned when knownHosts is given", async () => {
  const log = path.join(tmpDir(), "ssh.log");
  const bin = fakeBin({
    ssh: `echo "$@" >> "$FAKE_LOG"
for a in "$@"; do if [ -f "$a" ]; then stat -c '%a' "$a" 2>/dev/null || stat -f '%Lp' "$a"; cat "$a"; fi; done >> "$FAKE_LOG"
exit 255`,
  });
  const out = await runTask(
    "git-clone",
    { url: "git@example.com:team/app.git", sshKey: "-----BEGIN KEY-----\nabc\n-----END KEY-----", knownHosts: "example.com ssh-ed25519 AAAA" },
    { fakeBin: bin, env: { FAKE_LOG: log } },
  );
  assert.equal(out.code, 1);
  assert.match(out.stderr, /CLONE_FAILED/);
  const seen = fs.readFileSync(log, "utf8");
  assert.match(seen, /StrictHostKeyChecking=yes/);
  assert.match(seen, /IdentitiesOnly=yes/);
  assert.match(seen, /^600$/m);
  assert.match(seen, /-----END KEY-----\n/);
  const keyFile = /-i (\S+)/.exec(seen)[1];
  assert.ok(!fs.existsSync(keyFile), "the key file is gone when the task exits");
});
