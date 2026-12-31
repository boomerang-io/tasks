import fs from "fs";
import path from "path";
import {
  TaskError,
  asBoolean,
  asInteger,
  asKeyValues,
  asList,
  exec,
  isSet,
  log,
  maskText,
  notAnOption,
  readParams,
  reasonFrom,
  requireParam,
  scratchDir,
  secretFile,
  setResults,
  workspacePath,
} from "../lib/task.js";
import { kubeEnv, kubeName } from "../lib/kube.js";

/**
 * helm-upgrade: a Helm release installed or upgraded to a chart version and a set of values.
 *
 * The uplift of the CICD worker's helm.sh and helm-upgrade.sh. What is kept: values from files in
 * the checkout and from `--set`, reusing the release's current values, waiting out a release that
 * another run left mid-upgrade, and rolling back when the upgrade fails. What is not: detecting
 * the chart or the release by listing the namespace, and treating a run as a success when only
 * some of several charts deployed - a release is named, and it either reached the cluster or the
 * task failed.
 *
 * The chart is a `repo/name` from `repoUrl`, an `oci://` reference, or a chart directory or
 * archive on the run workspace.
 */
export async function run() {
  const input = readParams();

  const release = kubeName("release", requireParam("release", input.release));
  const chartParam = notAnOption("chart", requireParam("chart", input.chart));
  const namespace = isSet(input.namespace) ? kubeName("namespace", input.namespace) : undefined;
  const version = isSet(input.version) ? notAnOption("version", input.version) : undefined;
  const install = asBoolean("install", input.install, true);
  const createNamespace = asBoolean("createNamespace", input.createNamespace, false);
  const reuseValues = asBoolean("reuseValues", input.reuseValues, false);
  const wait = asBoolean("wait", input.wait, true);
  const rollbackOnFailure = asBoolean("rollbackOnFailure", input.rollbackOnFailure, false);
  const timeoutSeconds = asInteger("timeoutSeconds", input.timeoutSeconds, 300, 1);
  const pendingWaitSeconds = asInteger("pendingWaitSeconds", input.pendingWaitSeconds, 300);
  const set = asKeyValues("set", input.set);
  const valuesFiles = asList(input.valuesFiles).map((file) => workspacePath(file));
  for (const file of valuesFiles) {
    if (!fs.existsSync(file)) {
      throw new TaskError("FILE_NOT_READABLE", `valuesFiles names '${file}', which is not on the workspace`);
    }
  }
  if (isSet(input.values)) {
    valuesFiles.push(secretFile("values.yaml", String(input.values)));
  }

  const { env, secrets } = kubeEnv(input);
  // Helm's own state (repositories, registry logins) lives with this run and goes with it.
  const home = path.join(scratchDir(), "helm");
  Object.assign(env, {
    HELM_CACHE_HOME: path.join(home, "cache"),
    HELM_CONFIG_HOME: path.join(home, "config"),
    HELM_DATA_HOME: path.join(home, "data"),
    HELM_REGISTRY_CONFIG: path.join(home, "registry.json"),
  });
  const helm = (args, options = {}) => exec("helm", args, { env, secrets, ...options });
  const scope = namespace ? ["--namespace", namespace] : [];

  const chart = await resolveChart({ input, chartParam, helm, secrets });

  // A release another run left pending refuses a new upgrade. Give that run time to finish.
  const deadline = Date.now() + pendingWaitSeconds * 1000;
  for (;;) {
    const status = await helm(["status", release, ...scope, "-o", "json"], { echo: false });
    const state = status.code === 0 ? (parse(status.stdout)?.info?.status ?? "") : "";
    if (!String(state).startsWith("pending") || Date.now() >= deadline) break;
    log.sys(`Release ${release} is ${state}; waiting for it to settle`);
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.HELM_PENDING_POLL_MS || 10000)));
  }

  const major = Number(/v?(\d+)\./.exec((await helm(["version", "--short"], { echo: false })).stdout)?.[1] ?? 3);
  const args = ["upgrade", release, chart, ...scope, `--timeout=${timeoutSeconds}s`, "-o", "json"];
  if (install) args.push("--install");
  if (createNamespace) args.push("--create-namespace");
  if (version) args.push("--version", version);
  if (reuseValues) args.push("--reuse-values");
  if (wait) args.push("--wait");
  // Helm 4 renamed --atomic.
  if (rollbackOnFailure) args.push(major >= 4 ? "--rollback-on-failure" : "--atomic");
  for (const file of valuesFiles) args.push("--values", file);
  for (const [key, value] of Object.entries(set)) args.push("--set", `${key}=${value}`);

  log.sys(`Upgrading release ${release}${namespace ? ` in ${namespace}` : ""} to ${chartParam}${version ? ` ${version}` : ""}`);
  // Not echoed: the arguments and the release's JSON can both carry values that are secrets.
  const out = await helm(args, { echo: false });
  if (out.code !== 0) {
    // Helm can quote a value back in its error, and a --set value may be a secret.
    const stderr = maskText(out.stderr, Object.values(set));
    process.stderr.write(stderr);
    throw new TaskError("UPGRADE_FAILED", `helm upgrade failed: ${reasonFrom(stderr)}`);
  }

  const result = parse(out.stdout) ?? {};
  await setResults({
    release,
    namespace: result.namespace ?? namespace ?? "",
    revision: result.version ?? "",
    status: result.info?.status ?? "",
    chartVersion: result.chart?.metadata?.version ?? "",
    appVersion: result.chart?.metadata?.appVersion ?? "",
  });
  log.good(`Release ${release} is at revision ${result.version ?? "?"} (${result.info?.status ?? "unknown"})`);
}

/** The chart argument for `helm upgrade`, after any repository or registry login it needs. */
async function resolveChart({ input, chartParam, helm, secrets }) {
  const username = isSet(input.repoUsername) ? String(input.repoUsername).trim() : undefined;
  const password = isSet(input.repoPassword) ? String(input.repoPassword) : undefined;
  if ((username === undefined) !== (password === undefined)) {
    throw new TaskError("MISSING_PARAM", "repoUsername and repoPassword are given together");
  }
  if (password) secrets.push(password);

  if (chartParam.startsWith("oci://")) {
    if (password) {
      const registry = chartParam.slice("oci://".length).split("/")[0];
      const login = await helm(["registry", "login", registry, "--username", username, "--password-stdin"], { input: password, echo: false });
      if (login.code !== 0) {
        throw new TaskError("REPO_FAILED", `could not log in to ${registry}: ${reasonFrom(login.stderr)}`);
      }
    }
    return chartParam;
  }

  if (isSet(input.repoUrl)) {
    const repoUrl = String(input.repoUrl).trim();
    if (!/^https?:\/\//i.test(repoUrl)) {
      throw new TaskError("INVALID_PARAM", "repoUrl must be an http(s):// chart repository; an OCI chart goes in chart as oci://...");
    }
    const add = ["repo", "add", "target", repoUrl, ...(password ? ["--username", username, "--password-stdin"] : [])];
    const added = await helm(add, { input: password ?? "", echo: false });
    if (added.code !== 0) {
      throw new TaskError("REPO_FAILED", `the chart repository could not be read: ${reasonFrom(added.stderr)}`);
    }
    // A chart named repo/name keeps its name; the repository is the one just added.
    return `target/${chartParam.split("/").pop()}`;
  }

  const local = workspacePath(chartParam);
  if (!fs.existsSync(local)) {
    throw new TaskError("FILE_NOT_READABLE", `chart names '${local}', which is not on the workspace; for a repository chart give repoUrl`);
  }
  return local;
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
