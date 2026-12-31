import fs from "fs";
import {
  TaskError,
  asChoice,
  asInteger,
  asList,
  exec,
  isSet,
  log,
  readParams,
  reasonFrom,
  secretFile,
  setResults,
  workspacePath,
} from "../lib/task.js";
import { kubeEnv, kubeName } from "../lib/kube.js";

/**
 * kubectl-apply: manifests applied to a cluster, from files on the run workspace or from the
 * param itself, optionally waiting for the workloads they roll out.
 *
 * The uplift of the CICD worker's kubernetes.sh, which applied a comma-separated list of files one
 * at a time and printed each before applying it - Secrets included. Here the files are applied in
 * one call, nothing is printed but the names of what changed, and the cluster comes from params
 * (lib/kube.js) rather than from a context the worker configured beforehand.
 */
export async function run() {
  const input = readParams();

  const files = asList(input.files).map((entry) => workspacePath(entry));
  const kustomize = isSet(input.kustomize) ? workspacePath(input.kustomize) : undefined;
  const namespace = isSet(input.namespace) ? kubeName("namespace", input.namespace) : undefined;
  const dryRun = asChoice("dryRun", input.dryRun, ["none", "client", "server"], "none");
  const waitFor = asList(input.waitFor).map((resource) => {
    if (!/^[a-z0-9.]+\/[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(resource)) {
      throw new TaskError("INVALID_PARAM", "waitFor entries are kind/name, such as deployment/api");
    }
    return resource;
  });
  const timeoutSeconds = asInteger("timeoutSeconds", input.timeoutSeconds, 300, 1);

  if (isSet(input.manifest)) {
    files.push(secretFile("manifest.yaml", String(input.manifest)));
  }
  if (files.length === 0 && !kustomize) {
    throw new TaskError("MISSING_PARAM", "one of files, manifest or kustomize is required");
  }
  if (files.length > 0 && kustomize) {
    throw new TaskError("INVALID_PARAM", "give files and manifest, or kustomize, not both");
  }
  for (const file of [...files, ...(kustomize ? [kustomize] : [])]) {
    if (!fs.existsSync(file)) {
      throw new TaskError("FILE_NOT_READABLE", `'${file}' is not on the workspace`);
    }
  }

  const { env, secrets } = kubeEnv(input);
  const scope = namespace ? ["--namespace", namespace] : [];
  const sources = kustomize ? ["-k", kustomize] : files.flatMap((file) => ["-f", file]);

  const out = await exec("kubectl", ["apply", ...sources, ...scope, `--dry-run=${dryRun}`, "-o", "name"], { env, secrets });
  if (out.code !== 0) {
    throw new TaskError("APPLY_FAILED", `kubectl apply failed: ${reasonFrom(out.stderr)}`);
  }
  const resources = out.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  // Written before any wait: what was applied was applied, whether or not it then rolls out.
  await setResults({ count: resources.length, resources: JSON.stringify(fitted(resources)) });

  if (dryRun === "none") {
    for (const resource of waitFor) {
      log.sys(`Waiting for ${resource} to roll out`);
      const rollout = await exec("kubectl", ["rollout", "status", resource, ...scope, `--timeout=${timeoutSeconds}s`], { env, secrets });
      if (rollout.code !== 0) {
        throw new TaskError("ROLLOUT_FAILED", `${resource} did not roll out within ${timeoutSeconds}s: ${reasonFrom(rollout.stderr)}`);
      }
    }
  }
  log.good(`${dryRun === "none" ? "Applied" : `Dry run (${dryRun}) of`} ${resources.length} resources`);
}

/** As many names as fit a result: a task's results share a few kilobytes between them. */
function fitted(names, budget = 2048) {
  const kept = [];
  let used = 2;
  for (const name of names) {
    used += name.length + 3;
    if (used > budget) break;
    kept.push(name);
  }
  return kept;
}
