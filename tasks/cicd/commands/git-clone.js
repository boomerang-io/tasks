import fs from "fs";
import path from "path";
import {
  TaskError,
  asBoolean,
  asInteger,
  exec,
  insideWorkspace,
  isSet,
  log,
  notAnOption,
  readParams,
  reasonFrom,
  requireParam,
  scratchDir,
  secretFile,
  setResults,
  workspacePath,
} from "../lib/task.js";

/**
 * git-clone: one commit of a repository checked out on the run workspace.
 *
 * The uplift of the CICD worker's git-clone.sh, which cloned over SSH only. Here:
 *
 * - HTTPS with a token (a GitHub App installation token, a personal access token, a deploy token)
 *   is sent the way git itself sends credentials, as Basic `<username>:<token>`. A GitHub
 *   installation token is refused as "invalid credentials" when sent as a Bearer header.
 * - The token is handed to git by a credential helper scoped to the repository's host and read
 *   from this process's environment, so it is never in the URL, in `.git/config`, or in an argument
 *   another process could list - and a submodule on another host does not receive it.
 * - A token is not sent over plain http:// unless allowHttpToken says the server has no TLS.
 * - SSH takes the private key as a param; it lives in a file only this run can read.
 * - The ref asked for is the ref checked out. A ref that cannot be found fails the task; it never
 *   falls back to whatever the default branch holds.
 */
export async function run() {
  const input = readParams();

  const url = cleanUrl(requireParam("url", input.url));
  const ref = isSet(input.ref) ? notAnOption("ref", input.ref) : "";
  const dest = workspacePath(isSet(input.path) ? input.path : "repository");
  const depth = asInteger("depth", input.depth, 1);
  const clean = asBoolean("clean", input.clean, false);
  const tags = asBoolean("tags", input.tags, false);
  const submodules = asBoolean("submodules", input.submodules, false);
  const lfs = asBoolean("lfs", input.lfs, false);
  const pullRequest = isSet(input.pullRequest) ? asInteger("pullRequest", input.pullRequest, undefined, 1) : undefined;
  const shallowSince = isSet(input.shallowSince) ? notAnOption("shallowSince", input.shallowSince) : "";

  const git = gitRunner(url, input);

  prepareDestination(dest, clean);
  log.sys(`Cloning ${url.display} into ${dest}`);
  await git.must(["init", "--quiet", dest], undefined, "CLONE_FAILED");
  await git.must(["remote", "add", "origin", url.value], dest, "CLONE_FAILED");

  const depthArgs = depth > 0 ? [`--depth=${depth}`] : [];
  const tagArgs = [tags ? "--tags" : "--no-tags"];
  const fetch = (refspecs, quiet = false) =>
    git.run(["fetch", "--quiet", "--no-recurse-submodules", ...depthArgs, ...tagArgs, "origin", ...refspecs], dest, quiet);

  // A pull request's head. From a fork it exists in this repository only under refs/pull/<n>/head,
  // so it is fetched first: the commit asked for below may be reachable from nowhere else.
  let pullRequestCommit = "";
  if (pullRequest !== undefined) {
    const prRef = `refs/pull/${pullRequest}/head`;
    const got = await fetch([`+${prRef}:${prRef}`]);
    if (got.code !== 0) {
      throw new TaskError("REF_NOT_FOUND", `pull request ${pullRequest} was not found on the remote: ${reasonFrom(got.stderr)}`);
    }
    pullRequestCommit = (await git.must(["rev-parse", prRef], dest, "CLONE_FAILED")).stdout.trim();
  }

  // With a pull request and no ref, the pull request's head is what is wanted.
  const target = !ref && pullRequestCommit ? { commit: pullRequestCommit, branch: "" } : await fetchTarget({ git, fetch, dest, ref, depth });

  const checkoutArgs = target.branch
    ? ["checkout", "--quiet", "-B", target.branch, target.commit]
    : ["checkout", "--quiet", "--detach", target.commit];
  await git.must(checkoutArgs, dest, "CLONE_FAILED");
  if (target.branch) {
    // So a later task's `git push` and `git pull` know where the branch lives.
    await git.run(["branch", "--quiet", `--set-upstream-to=origin/${target.branch}`, target.branch], dest, true);
  }

  if (shallowSince) {
    // History back to a date, for a task that reads what changed. Nothing since that date is not a
    // failure: the checkout stands as it is.
    const deepen = await git.run(
      ["fetch", "--quiet", "--no-tags", `--shallow-since=${shallowSince}`, "origin", target.branch || target.commit],
      dest,
      true,
    );
    if (deepen.code !== 0) {
      log.warn(`No history since ${shallowSince} beyond the checked-out commit`);
    }
  }

  if (lfs) {
    await git.must(["lfs", "install", "--local"], dest, "LFS_FAILED");
    await git.must(["lfs", "pull"], dest, "LFS_FAILED");
  }

  if (submodules) {
    await git.must(["submodule", "update", "--init", "--recursive", ...depthArgs], dest, "SUBMODULE_FAILED");
  }

  const commit = (await git.must(["rev-parse", "HEAD"], dest, "CLONE_FAILED")).stdout.trim();
  const commitDate = (await git.must(["show", "-s", "--format=%cI", "HEAD"], dest, "CLONE_FAILED")).stdout.trim();

  await setResults({
    commit,
    commitShort: commit.slice(0, 7),
    commitDate,
    branch: target.branch,
    path: dest,
    pullRequestCommit,
  });
  log.good(`Checked out ${commit}${target.branch ? ` on ${target.branch}` : ""} at ${dest}`);
}

const ALLOWED = /^(https?:\/\/|ssh:\/\/|file:\/\/)/i;
const SCP_LIKE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/;

/**
 * The repository URL, checked. Credentials inside a URL would be written to `.git/config` on the
 * shared workspace and printed in git's own messages, so a URL that carries them is refused.
 */
function cleanUrl(raw) {
  const value = String(raw).trim();
  if (SCP_LIKE.test(value)) {
    return { value, display: value, protocol: "ssh", origin: undefined };
  }
  if (!ALLOWED.test(value)) {
    throw new TaskError("INVALID_PARAM", "url must be an https://, http://, ssh://, file:// or git@host:path repository URL");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new TaskError("INVALID_PARAM", "url is not a valid URL");
  }
  const protocol = parsed.protocol.replace(":", "");
  if ((protocol === "https" || protocol === "http") && (parsed.username || parsed.password)) {
    throw new TaskError("INVALID_PARAM", "url must not contain credentials; give them in the token param");
  }
  return {
    value,
    display: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
    protocol,
    origin: protocol === "https" || protocol === "http" ? `${parsed.protocol}//${parsed.host}` : undefined,
  };
}

/** The destination exists and is empty; `clean` empties what an earlier attempt left there. */
function prepareDestination(dest, clean) {
  if (fs.existsSync(dest)) {
    if (!fs.statSync(dest).isDirectory()) {
      throw new TaskError("INVALID_PARAM", `path names '${dest}', which is a file`);
    }
    const entries = fs.readdirSync(dest);
    if (entries.length > 0) {
      if (!clean) {
        throw new TaskError("DESTINATION_NOT_EMPTY", `'${dest}' is not empty; set clean to true to replace what is there`);
      }
      // clean deletes. It does so only below the run workspace: never the workspace itself, which
      // other tasks' files share, and never a directory somewhere else in the container.
      if (!insideWorkspace(dest)) {
        throw new TaskError("INVALID_PARAM", `clean only empties a directory inside the workspace, and '${dest}' is not one`);
      }
      for (const entry of entries) {
        fs.rmSync(path.join(dest, entry), { recursive: true, force: true });
      }
    }
  } else {
    try {
      fs.mkdirSync(dest, { recursive: true });
    } catch (e) {
      throw new TaskError("WORKSPACE_NOT_WRITABLE", `'${dest}' could not be created (${e.code}); does the workflow have a workspace, and can user ${process.getuid?.()} write to it?`);
    }
  }
}

/**
 * A `git` that carries the run's credentials and nothing else's. Every call clears any credential
 * helper the image or user configuration brings, never prompts, and only speaks the protocols a
 * repository URL can use here.
 */
function gitRunner(url, input) {
  const config = ["-c", "credential.helper=", "-c", "init.defaultBranch=main", "-c", "advice.detachedHead=false"];
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    // A submodule cannot name a local path or a program as its transport.
    GIT_ALLOW_PROTOCOL: url.protocol === "file" ? "file:https:http:ssh" : "https:http:ssh",
  };
  const secrets = [];

  const token = isSet(input.token) ? String(input.token).trim() : "";
  const sshKey = isSet(input.sshKey) ? String(input.sshKey) : "";

  if (token) {
    if (!url.origin) {
      throw new TaskError("INVALID_PARAM", "token authenticates an https:// url; an ssh url takes sshKey");
    }
    if (url.protocol === "http" && !asBoolean("allowHttpToken", input.allowHttpToken, false)) {
      throw new TaskError("INVALID_PARAM", "url is http://, which would send the token unencrypted; use https://, or set allowHttpToken to true for a server that has no TLS");
    }
    env.TASK_GIT_USERNAME = isSet(input.username) ? String(input.username).trim() : "x-access-token";
    env.TASK_GIT_PASSWORD = token;
    secrets.push(token, Buffer.from(`${env.TASK_GIT_USERNAME}:${token}`).toString("base64"));
    // Scoped to the repository's own host; the helper's text holds no secret, only where to read it.
    const helper = `!f() { test "$1" = get && printf 'username=%s\\npassword=%s\\n' "$TASK_GIT_USERNAME" "$TASK_GIT_PASSWORD"; }; f`;
    config.push("-c", `credential.${url.origin}.helper=${helper}`);
  }

  if (sshKey || url.protocol === "ssh") {
    const options = ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes"];
    if (sshKey) {
      // OpenSSH refuses a key file that does not end in a newline.
      const keyFile = secretFile("id_git", sshKey.endsWith("\n") ? sshKey : `${sshKey}\n`);
      options.push("-i", keyFile);
    }
    if (isSet(input.knownHosts)) {
      // The host's key is pinned: anything else is refused.
      const hostsFile = secretFile("known_hosts", `${String(input.knownHosts).trim()}\n`);
      options.push("-o", `UserKnownHostsFile=${hostsFile}`, "-o", "StrictHostKeyChecking=yes");
    } else {
      // No pin given: the key the host presents on first contact is accepted, as the CICD worker did.
      options.push("-o", `UserKnownHostsFile=${path.join(scratchDir(), "known_hosts")}`, "-o", "StrictHostKeyChecking=accept-new");
    }
    env.GIT_SSH_COMMAND = ["ssh", ...options].join(" ");
  }

  const runGit = (args, cwd, quiet = false) => exec("git", [...config, ...args], { cwd, env, secrets, echo: !quiet });
  return {
    run: runGit,
    async must(args, cwd, reason) {
      const out = await runGit(args, cwd, true);
      if (out.code !== 0) {
        throw new TaskError(reason, `git ${args[0]} failed: ${reasonFrom(out.stderr)}`);
      }
      return out;
    },
  };
}

const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;
const ABBREVIATED_SHA = /^[0-9a-f]{7,39}$/i;

/**
 * Fetches what `ref` names and says what to check out: { commit, branch }. A branch is checked out
 * as that branch; a tag, a commit or any other ref leaves HEAD detached, so `branch` is empty.
 */
async function fetchTarget({ git, fetch, dest, ref, depth }) {
  const resolve = async (name) => {
    const out = await git.run(["rev-parse", "--verify", "--quiet", `${name}^{commit}`], dest, true);
    return out.code === 0 ? out.stdout.trim() : "";
  };
  const fetchBranch = async (branch) => {
    const got = await fetch([`+refs/heads/${branch}:refs/remotes/origin/${branch}`], true);
    return got.code === 0 ? { commit: await resolve(`refs/remotes/origin/${branch}`), branch } : undefined;
  };

  if (!ref) {
    // The remote's default branch, by name, so the checkout is on a branch as a plain clone is.
    const head = await git.run(["ls-remote", "--symref", "origin", "HEAD"], dest, true);
    if (head.code !== 0) {
      throw new TaskError("CLONE_FAILED", `the repository could not be read: ${reasonFrom(head.stderr)}`);
    }
    const named = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(head.stdout);
    if (named) {
      const target = await fetchBranch(named[1]);
      if (target?.commit) return target;
    }
    const got = await fetch(["HEAD"]);
    if (got.code !== 0) {
      throw new TaskError("CLONE_FAILED", `the repository has nothing to check out: ${reasonFrom(got.stderr)}`);
    }
    return { commit: await resolve("FETCH_HEAD"), branch: "" };
  }

  if (FULL_SHA.test(ref)) {
    // Already here when a pull request ref brought it.
    let commit = await resolve(ref);
    if (!commit) {
      const got = await fetch([ref], true);
      commit = got.code === 0 ? await resolve(ref) : "";
    }
    if (!commit && depth > 0) {
      // A server that will not serve a commit by its id: take the branches' history and look there.
      log.sys("The remote does not serve that commit directly; fetching full history to find it");
      await git.run(["fetch", "--quiet", "--no-tags", "--unshallow", "origin", "+refs/heads/*:refs/remotes/origin/*"], dest, true);
      await git.run(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"], dest, true);
      commit = await resolve(ref);
    }
    if (!commit) {
      throw new TaskError("REF_NOT_FOUND", `commit ${ref} was not found on the remote`);
    }
    return { commit, branch: "" };
  }

  if (!ref.startsWith("refs/")) {
    const branch = await fetchBranch(ref);
    if (branch?.commit) return branch;
    const tag = await fetch([`+refs/tags/${ref}:refs/tags/${ref}`], true);
    if (tag.code === 0) {
      const commit = await resolve(`refs/tags/${ref}`);
      if (commit) return { commit, branch: "" };
    }
  } else if (ref.startsWith("refs/heads/")) {
    const branch = await fetchBranch(ref.slice("refs/heads/".length));
    if (branch?.commit) return branch;
  }

  // Any other ref the remote will serve: a full ref name.
  const got = await fetch([ref], true);
  let commit = got.code === 0 ? await resolve("FETCH_HEAD") : "";
  if (!commit && ABBREVIATED_SHA.test(ref)) {
    // No server looks up an abbreviated commit id; the branches' history can.
    log.sys("Looking for an abbreviated commit id in the branches' history");
    await git.run(["fetch", "--quiet", "--no-tags", ...(depth > 0 ? ["--unshallow"] : []), "origin", "+refs/heads/*:refs/remotes/origin/*"], dest, true);
    await git.run(["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/*:refs/remotes/origin/*"], dest, true);
    commit = await resolve(ref);
  }
  if (!commit) {
    throw new TaskError("REF_NOT_FOUND", `ref '${ref}' was not found on the remote: ${reasonFrom(got.stderr, "no such ref")}`);
  }
  return { commit, branch: "" };
}
