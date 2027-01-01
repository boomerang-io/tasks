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

/** Whether a path is strictly inside the run workspace: not the workspace itself, not outside it. */
export function insideWorkspace(file) {
  const relative = path.relative(WORKSPACE_ROOT, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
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
    const emit = (stream, text) => {
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (echo) process[stream].write(text);
      tee?.write(text);
    };
    const pipes = { stdout: maskedStream(secrets, (text) => emit("stdout", text)), stderr: maskedStream(secrets, (text) => emit("stderr", text)) };
    child.stdout.on("data", (chunk) => pipes.stdout.write(chunk.toString()));
    child.stderr.on("data", (chunk) => pipes.stderr.write(chunk.toString()));
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      clearTimeout(killer);
      pipes.stdout.end();
      pipes.stderr.end();
      resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr, timedOut });
    });
  });
}

/** Masks every secret in a piece of text. Values under four characters would mask ordinary output. */
export function maskText(text, secrets) {
  return secrets
    .filter((secret) => typeof secret === "string" && secret.length >= 4)
    .reduce((acc, secret) => acc.split(secret).join("****"), text);
}

/**
 * Masks a stream of output. A program writes in chunks that can end anywhere, so a secret can
 * arrive split across two of them; text is therefore held until its line is complete, or, for a
 * line with no end in sight, all but a tail long enough to hold the start of any secret.
 */
function maskedStream(secrets, sink) {
  const values = secrets.filter((secret) => typeof secret === "string" && secret.length >= 4);
  if (values.length === 0) return { write: sink, end() {} };
  const keep = Math.max(...values.map((secret) => secret.length)) - 1;
  let held = "";
  return {
    write(text) {
      held += text;
      const lineEnd = held.lastIndexOf("\n");
      let cut = lineEnd + 1;
      if (cut === 0 && held.length > 8192 + keep) {
        // Cut only where no secret straddles the cut: mask first, then keep the tail unmasked text.
        cut = held.length - keep;
        while (cut > 0 && values.some((secret) => straddles(held, cut, secret))) cut -= 1;
      }
      if (cut > 0) {
        sink(maskText(held.slice(0, cut), values));
        held = held.slice(cut);
      }
    },
    end() {
      if (held) sink(maskText(held, values));
      held = "";
    },
  };
}

/** Whether an occurrence of `secret` in `text` spans position `cut`. */
function straddles(text, cut, secret) {
  const from = Math.max(0, cut - secret.length + 1);
  const at = text.indexOf(secret, from);
  return at !== -1 && at < cut && at + secret.length > cut;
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

/**
 * A list as a result: a JSON array of as many of its items, from the first, as fit the budget.
 * A task's results travel together as JSON in a few kilobytes, and going over loses every one of
 * them, so the size counted is the encoded one: the array's quotes are escaped on the way.
 */
export function listResult(items, budget = 2048) {
  const size = (list) => Buffer.byteLength(JSON.stringify(JSON.stringify(list)));
  const kept = [...items];
  while (kept.length > 0 && size(kept) > budget) kept.pop();
  return JSON.stringify(kept);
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
