import fs from "fs";
import path from "path";
import { presetScript } from "../lib/presets.js";
import {
  TaskError,
  asBoolean,
  asInteger,
  asKeyValues,
  exec,
  isSet,
  log,
  readParams,
  requireParam,
  secretFile,
  setResults,
  workspacePath,
} from "../lib/task.js";

/**
 * run-build: the repository's own build, test or package command, run in a directory of the run
 * workspace on an image that has the toolchains.
 *
 * This replaces the CICD worker's script per toolchain and verb (compile-java.sh, compile-node.sh,
 * unit-node.sh, compile-package-jar.sh and the rest). Those wrapped `mvn`, `gradle`, `npm` and
 * `pip`; the command a repository builds with is the repository's to say, so here it is a param,
 * and what the platform owns is the image, the time limit and a result a workflow can branch on.
 *
 * With failOnError false the task succeeds whatever the script does and the `succeeded` result
 * says how it went, for a workflow that decides for itself what a failed build means.
 */
export async function run({ preset } = {}) {
  const input = readParams();

  // A preset (maven-build and the like) has a script of its own, which a given one replaces. Blank
  // counts as not given, however it got there: a node saved with an empty Script runs the preset.
  const own = isSet(input.script) && String(input.script).trim() !== "";
  const script = preset && !own ? presetScript(preset) : requireParam("script", input.script);
  const dir = workspacePath(isSet(input.path) ? input.path : "repository");
  const shell = isSet(input.shell) ? String(input.shell).trim() : "/bin/bash";
  const timeoutSeconds = asInteger("timeoutSeconds", input.timeoutSeconds, 1800, 1);
  const failOnError = asBoolean("failOnError", input.failOnError, true);
  const env = { ...asKeyValues("env", input.env), ...asKeyValues("secretEnv", input.secretEnv) };
  const logFile = isSet(input.logFile) ? workspacePath(input.logFile) : undefined;

  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new TaskError("INVALID_PARAM", `path names '${dir}', which is not a directory on the workspace`);
  }
  if (!path.isAbsolute(shell) || !fs.existsSync(shell)) {
    throw new TaskError("INVALID_PARAM", `shell names '${shell}', which is not in this image`);
  }

  let tee;
  if (logFile) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    tee = fs.createWriteStream(logFile);
  }

  // The script sees the image's environment and what env and secretEnv add - not this task's own
  // params, one of which holds every secret it was given.
  const childEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("PARAM_") && name !== "RESULTS_PATH"),
  );
  Object.assign(childEnv, env);

  // From a file, so a long script is not an argument; -e stops it at its first failing command.
  const scriptFile = secretFile("build.sh", script.endsWith("\n") ? script : `${script}\n`);
  const secrets = Object.values(asKeyValues("secretEnv", input.secretEnv));

  if (preset) {
    log.sys(own ? `Running the Script given in place of ${preset}'s own` : `Running ${preset}'s own script:\n${script}`);
  }
  log.sys(`Running the script in ${dir} with ${shell} (limit ${timeoutSeconds}s)`);
  const started = Date.now();
  const out = await exec(shell, ["-e", scriptFile], {
    cwd: dir,
    env: childEnv,
    secrets,
    timeoutMs: timeoutSeconds * 1000,
    tee,
  });
  const durationSeconds = Math.round((Date.now() - started) / 1000);
  if (tee) {
    await new Promise((resolve) => tee.end(resolve));
  }

  // 124 is what `timeout` reports, so a workflow reads a timed-out build the way a shell would.
  const exitCode = out.timedOut ? 124 : out.code;
  const succeeded = exitCode === 0;
  await setResults({
    exitCode,
    succeeded,
    timedOut: out.timedOut,
    durationSeconds,
    logFile: logFile ?? "",
  });

  if (succeeded) {
    log.good(`The script finished in ${durationSeconds}s`);
    return;
  }
  const what = out.timedOut ? `did not finish within ${timeoutSeconds}s` : `exited with code ${exitCode}`;
  if (failOnError) {
    throw new TaskError(out.timedOut ? "TIMED_OUT" : "SCRIPT_FAILED", `the script ${what}`);
  }
  log.warn(`The script ${what}; failOnError is false, so the task succeeds and 'succeeded' is false`);
}
