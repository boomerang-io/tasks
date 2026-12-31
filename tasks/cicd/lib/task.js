import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { log, params as rawParams, results as writeResults } from "@boomerang-io/task-core";

/**
 * What every command in this package shares: reading params, failing with a reason the task author
 * can act on, running a program without a shell, and writing results.
 *
 * Every param reaches the container as a string (PARAM_NAMES / PARAM_<NAME>, read by task-core).
 * Nothing here logs a param's value: any of them may be a credential.
 */

/** Relative paths resolve against the run workspace's conventional mount. */
export const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || "/workspace";

/** A failure the task author can act on. The reason is a prefix that is greppable in a run log. */
export class TaskError extends Error {
  constructor(reason, message) {
    super(`${reason} - ${message}`);
    this.name = "TaskError";
    this.reason = reason;
  }
}

export function readParams() {
  return rawParams ?? {};
}

/** A param counts as given when it is a non-empty string. Flow sends an unset optional as "". */
export function isSet(value) {
  return typeof value === "string" ? value.trim() !== "" : value !== undefined && value !== null;
}

export function requireParam(name, value) {
  if (!isSet(value)) {
    throw new TaskError("MISSING_PARAM", `the '${name}' param is required`);
  }
  return value;
}

export function asBoolean(name, value, fallback) {
  if (!isSet(value)) return fallback;
  const text = String(value).trim().toLowerCase();
  if (text === "true") return true;
  if (text === "false") return false;
  throw new TaskError("INVALID_PARAM", `${name} must be 'true' or 'false'`);
}

export function asInteger(name, value, fallback, min = 0) {
  if (!isSet(value)) return fallback;
  const text = String(value).trim();
  if (!/^[0-9]+$/.test(text) || Number(text) < min) {
    throw new TaskError("INVALID_PARAM", `${name} must be a whole number of at least ${min}`);
  }
  return Number(text);
}

/** A comma- or newline-separated list param, trimmed, blanks dropped. */
export function asList(value) {
  if (!isSet(value)) return [];
  return String(value)
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

/** One of a fixed set of words, case-insensitive; blank is the fallback. */
export function asChoice(name, value, choices, fallback) {
  if (!isSet(value)) return fallback;
  const text = String(value).trim().toLowerCase();
  if (!choices.includes(text)) {
    throw new TaskError("INVALID_PARAM", `${name} must be one of ${choices.join(", ")}`);
  }
  return text;
}

/**
 * KEY=VALUE lines as an object. Blank lines and lines starting with # are skipped; a value keeps
 * everything after the first "=". An error names the line number, never the line.
 */
export function asKeyValues(name, value) {
  const out = {};
  if (!isSet(value)) return out;
  String(value)
    .split("\n")
    .forEach((line, index) => {
      const text = line.trim();
      if (text === "" || text.startsWith("#")) return;
      const at = text.indexOf("=");
      const key = at > 0 ? text.slice(0, at).trim() : "";
      if (!/^[A-Za-z_][A-Za-z0-9_.\-[\]/]*$/.test(key)) {
        throw new TaskError("INVALID_PARAM", `${name} line ${index + 1} is not KEY=VALUE`);
      }
      out[key] = text.slice(at + 1);
    });
  return out;
}

/** An absolute path as given; a relative one against the run workspace. */
export function workspacePath(value) {
  const trimmed = String(value).trim();
  return path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(WORKSPACE_ROOT, trimmed);
}

/**
 * A value that will be a program argument where an option could also go: it must not look like
 * one. The programs here are run without a shell, so this is the only way a param can change what
 * they do.
 */
export function notAnOption(name, value) {
  const text = String(value).trim();
  if (text.startsWith("-") || /[\0\n\r]/.test(text)) {
    throw new TaskError("INVALID_PARAM", `${name} must not start with '-' or contain a line break`);
  }
  return text;
}

/** A private scratch directory, removed when the process exits, for key files and the like. */
let scratch;
export function scratchDir() {
  if (!scratch) {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "task-cicd-"));
    fs.chmodSync(scratch, 0o700);
    process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
  }
  return scratch;
}

/** Writes a file only its owner can read, in the scratch directory; returns its path. */
export function secretFile(name, content) {
  const file = path.join(scratchDir(), name);
  fs.writeFileSync(file, content, { mode: 0o600 });
  return file;
}

/**
 * Runs a program with an argument array: no shell, so no param is ever parsed as shell.
 *
 * - echo: copy the program's stdout and stderr to this task's log as it runs (default true)
 * - input: text for its stdin
 * - secrets: values masked out of anything echoed or returned
 * - timeoutMs: stop it (and what it started) after this long; resolves with timedOut
 * - tee: a writable stream that also receives the output
 *
 * Resolves { code, stdout, stderr, timedOut }; a program that cannot be started is TOOL_NOT_FOUND.
 */
export function exec(command, args, options = {}) {
  const { cwd, env, input, echo = true, secrets = [], timeoutMs, tee } = options;
  const mask = masker(secrets);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: env ?? process.env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: timeoutMs !== undefined,
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer;
    let killer;
    if (timeoutMs !== undefined) {
      const stop = (signal) => {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // already gone
        }
      };
      timer = setTimeout(() => {
        timedOut = true;
        stop("SIGTERM");
        killer = setTimeout(() => stop("SIGKILL"), 5000);
      }, timeoutMs);
    }
    child.on("error", (e) => {
      clearTimeout(timer);
      clearTimeout(killer);
      reject(e.code === "ENOENT" ? new TaskError("TOOL_NOT_FOUND", `'${command}' is not in this image`) : e);
    });
    child.stdout.on("data", (chunk) => {
      const text = mask(chunk.toString());
      stdout += text;
      if (echo) process.stdout.write(text);
      tee?.write(text);
    });
    child.stderr.on("data", (chunk) => {
      const text = mask(chunk.toString());
      stderr += text;
      if (echo) process.stderr.write(text);
      tee?.write(text);
    });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killer);
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr, timedOut });
    });
  });
}

function masker(secrets) {
  const values = secrets.filter((s) => typeof s === "string" && s.length >= 4);
  if (values.length === 0) return (text) => text;
  return (text) => values.reduce((acc, secret) => acc.split(secret).join("****"), text);
}

/** The last line a program wrote that says what went wrong, short enough for a reason. */
export function reasonFrom(text, fallback = "exited non-zero") {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const line =
    lines.find((l) => /^[*-]\s/.test(l)) ?? [...lines].reverse().find((l) => /error|fatal|fail/i.test(l)) ?? lines.at(-1);
  if (!line) return fallback;
  return line
    .replace(/^[*-]\s*/, "")
    .replace(/\s+/g, " ")
    .slice(0, 200);
}

export async function setResults(values) {
  await writeResults(values);
}

/** The life of one command: run it, report a failure on stderr, set the exit code. */
export async function main(label, run) {
  try {
    await run();
  } catch (e) {
    // A TaskError carries a reason the author can act on; anything else is a bug in the task, and
    // its stack is what makes that debuggable.
    console.error(`${label}: ${e.name === "TaskError" ? e.message : (e.stack ?? e.message)}`);
    process.exit(1);
  }
}

export { log };
