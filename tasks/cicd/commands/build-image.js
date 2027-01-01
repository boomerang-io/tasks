import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import { authKey, basicAuth, imageRef, imageTag, repositoryOf, writeDockerConfig } from "../lib/registry.js";
import {
  TaskError,
  asBoolean,
  asChoice,
  asInteger,
  asKeyValues,
  asList,
  exec,
  isSet,
  listResult,
  log,
  readParams,
  reasonFrom,
  scratchDir,
  secretFile,
  setResults,
  workspacePath,
} from "../lib/task.js";

/**
 * build-image: a container image built from a Dockerfile with BuildKit and pushed to a registry,
 * with no Docker daemon and no privileged pod.
 *
 * The uplift of the CICD worker's package-container.sh (img) and package-container-kaniko.sh
 * (kaniko). Neither is carried over: img is unmaintained, and kaniko's upstream is archived and
 * cannot build an ordinary Dockerfile as a non-root user. What changes besides the builder: the
 * registry password is in a registry config only this run can read (the kaniko script printed
 * it), build secrets are BuildKit secrets and not build arguments, every value reaches the
 * builder as one argument with no shell between, and the digest that was pushed is a result.
 *
 * Two ways to have a builder, and the same build either way:
 * - blank buildkitHost: a rootless BuildKit daemon is started in this pod for the one build. It
 *   needs a pod that may create a user namespace, which a restrictive cluster does not allow;
 * - buildkitHost set: the build runs on a BuildKit daemon the operator runs, and this pod is only
 *   its client, which needs nothing of the pod at all.
 */
export async function run() {
  const input = readParams();

  const context = workspacePath(isSet(input.path) ? input.path : "repository");
  if (!fs.existsSync(context) || !fs.statSync(context).isDirectory()) {
    throw new TaskError("INVALID_PARAM", `path '${context}' is not a directory; it is the build context, such as the checkout`);
  }
  const dockerfile = path.resolve(context, isSet(input.dockerfile) ? String(input.dockerfile).trim() : "Dockerfile");
  if (!fs.existsSync(dockerfile) || !fs.statSync(dockerfile).isFile()) {
    throw new TaskError("INVALID_PARAM", `dockerfile '${dockerfile}' is not a file; it is relative to path`);
  }

  const push = asBoolean("push", input.push, true);
  const tlsVerify = asBoolean("tlsVerify", input.tlsVerify, true);
  const timeoutSeconds = asInteger("timeoutSeconds", input.timeoutSeconds, 3600, 1);
  let image = "";
  if (isSet(input.image)) {
    image = imageRef("image", input.image);
    if (image.includes("@")) {
      throw new TaskError("INVALID_PARAM", "image is where to push, with a tag; a digest is what the build produces");
    }
    if (repositoryOf(image) === image) image = `${image}:latest`;
  } else if (push) {
    throw new TaskError("MISSING_PARAM", "image is required: the reference to push to, such as registry.example.com/team/app:1.2.3. Set push to false to build without pushing");
  }
  const names = image ? [image, ...asList(input.additionalTags).map((tag) => `${repositoryOf(image)}:${imageTag("additionalTags", tag)}`)] : [];

  const platforms = asList(input.platforms).map((platform) => {
    if (!/^[a-z0-9]+\/[a-z0-9]+(\/[a-z0-9]+)?$/.test(platform)) {
      throw new TaskError("INVALID_PARAM", "platforms holds os/arch values, such as linux/amd64, linux/arm64; blank builds for the builder's own");
    }
    return platform;
  });
  const target = isSet(input.target) ? String(input.target).trim() : "";
  if (target && !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(target)) {
    throw new TaskError("INVALID_PARAM", "target is the name of a stage in the Dockerfile");
  }
  const buildArgs = asKeyValues("buildArgs", input.buildArgs);
  const labels = asKeyValues("labels", input.labels);
  const buildSecrets = asKeyValues("buildSecrets", input.buildSecrets);
  const cache = isSet(input.cache) ? imageRef("cache", input.cache) : "";
  // Attestations BuildKit attaches to the image it pushes: an SBOM of what it built, and
  // provenance saying how. They travel with the image, so they need one to be pushed.
  const sbom = asBoolean("sbom", input.sbom, false);
  const provenance = asChoice("provenance", input.provenance, ["none", "min", "max"], "none");
  const sbomGenerator = isSet(input.sbomGenerator) ? imageRef("sbomGenerator", input.sbomGenerator) : "";
  if (!push && (sbom || provenance !== "none")) {
    throw new TaskError("INVALID_PARAM", "sbom and provenance are attached to the pushed image; with push off there is nothing to attach them to");
  }
  if (sbomGenerator && !sbom) {
    throw new TaskError("INVALID_PARAM", "sbomGenerator is the image that writes the SBOM; set sbom to true to use it");
  }

  // One registry config for the run. BuildKit's client reads it and answers the daemon's requests
  // for a credential, so the daemon, in this pod or the operator's, is never handed a password.
  const secrets = Object.values(buildSecrets).filter((value) => value !== "");
  const auths = {};
  const addAuth = (key, username, password) => {
    const auth = basicAuth(username, password);
    secrets.push(String(password), auth);
    auths[key] = { auth };
  };
  if (isSet(input.username) || isSet(input.password)) {
    if (!isSet(input.username) || !isSet(input.password)) {
      throw new TaskError("MISSING_PARAM", "username and password are given together");
    }
    if (!image) {
      throw new TaskError("INVALID_PARAM", "username and password are for the registry of image; with no image, name the registry in registryCredentials");
    }
    addAuth(authKey(image), input.username, input.password);
  }
  // Further registries, for a base image or a cache somewhere else: "host username password".
  String(isSet(input.registryCredentials) ? input.registryCredentials : "")
    .split("\n")
    .forEach((line, index) => {
      const text = line.trim();
      if (text === "" || text.startsWith("#")) return;
      const [host, username, ...rest] = text.split(/\s+/);
      const password = rest.join(" ");
      if (!/^[A-Za-z0-9][A-Za-z0-9.-]*(:\d+)?$/.test(host ?? "") || !username || !password) {
        throw new TaskError("INVALID_PARAM", `registryCredentials line ${index + 1} is not 'registry username password'`);
      }
      addAuth(authKey(`${host}/x`), username, password);
    });
  // The builder's programs are given the registry config and nothing of the task's params: what
  // they need of those is in their arguments and in private files.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PARAM_") && name !== "RESULTS_PATH")), DOCKER_CONFIG: writeDockerConfig(auths) };

  const insecure = tlsVerify ? "" : ",registry.insecure=true";
  const metadataFile = path.join(scratchDir(), "metadata.json");
  const args = [
    "build",
    "--frontend",
    "dockerfile.v0",
    "--local",
    `context=${context}`,
    "--local",
    `dockerfile=${path.dirname(dockerfile)}`,
    "--opt",
    `filename=${path.basename(dockerfile)}`,
    "--progress",
    "plain",
    "--metadata-file",
    metadataFile,
  ];
  if (target) args.push("--opt", `target=${target}`);
  if (platforms.length) args.push("--opt", `platform=${platforms.join(",")}`);
  // A build argument is recorded in the image's history: it is not where a secret goes.
  for (const [key, value] of Object.entries(buildArgs)) args.push("--opt", `build-arg:${key}=${value}`);
  for (const [key, value] of Object.entries(labels)) args.push("--opt", `label:${key}=${value}`);
  // A build secret is mounted for the one RUN that asks for it (--mount=type=secret,id=KEY) and
  // is in no layer. It reaches the builder as a private file, not as an argument.
  Object.entries(buildSecrets).forEach(([key, value], index) => {
    if (!/^[A-Za-z0-9_.-]+$/.test(key)) {
      throw new TaskError("INVALID_PARAM", "a buildSecrets key is letters, digits, '_', '.' and '-'");
    }
    args.push("--secret", `id=${key},src=${secretFile(`build-secret-${index}`, value)}`);
  });
  // The SBOM is written by a scanner image the builder pulls and runs over the result: Docker's
  // by default, from Docker Hub, or the one named, for a cluster that cannot reach it.
  if (sbom) args.push("--opt", `attest:sbom=${sbomGenerator ? `generator=${sbomGenerator}` : ""}`);
  if (provenance !== "none") args.push("--opt", `attest:provenance=mode=${provenance}`);
  if (cache) {
    args.push("--import-cache", `type=registry,ref=${cache}${insecure}`);
    args.push("--export-cache", `type=registry,ref=${cache},mode=max${insecure}`);
  }
  if (push) {
    // One output for every name, so all of them are the one manifest and share its digest.
    args.push("--output", `type=image,"name=${names.join(",")}",push=true${insecure}`);
  }

  const tls = ["caCertificate", "clientCertificate", "clientKey"].filter((name) => isSet(input[name]));
  if (tls.length && !isSet(input.buildkitHost)) {
    throw new TaskError("INVALID_PARAM", `${tls[0]} is for a BuildKit daemon named in buildkitHost`);
  }
  const builder = isSet(input.buildkitHost) ? remoteBuilder(String(input.buildkitHost).trim(), input) : await startBuilder(env);
  let out;
  const started = Date.now();
  try {
    log.sys(`Building ${dockerfile} with context ${context}${platforms.length ? ` for ${platforms.join(", ")}` : ""}${push ? `, pushing ${names.join(", ")}` : ", not pushing"}`);
    out = await exec("buildctl", ["--addr", builder.addr, ...builder.flags, ...args], { env, secrets, timeoutMs: timeoutSeconds * 1000 });
  } finally {
    await builder.stop();
  }
  if (out.timedOut) {
    throw new TaskError("BUILD_TIMEOUT", `the build was stopped after ${timeoutSeconds} seconds; raise timeoutSeconds if it needs longer`);
  }
  if (out.code !== 0) {
    throw new TaskError("BUILD_FAILED", `the build failed: ${reasonFrom(out.stderr)}`);
  }

  let digest = "";
  try {
    digest = String(JSON.parse(fs.readFileSync(metadataFile, "utf8"))["containerimage.digest"] ?? "");
  } catch {
    // No metadata is what a build with nothing to output writes.
  }
  if (push && !/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new TaskError("BUILD_FAILED", "the build finished but reported no digest for what it pushed");
  }
  await setResults({
    digest: push ? digest : "",
    image: push ? `${repositoryOf(image)}@${digest}` : "",
    destinations: listResult(push ? names : []),
    pushed: push,
    attestations: [sbom ? "sbom" : "", provenance !== "none" ? `provenance:${provenance}` : ""].filter(Boolean).join(","),
    durationSeconds: Math.round((Date.now() - started) / 1000),
  });
  log.good(push ? `Built and pushed ${names.join(", ")} (${digest})` : "Built; nothing was pushed");
}

/**
 * A BuildKit daemon somewhere else: this pod is its client and nothing more. Over tcp:// the
 * daemon should ask for a client certificate, or anything that can reach it can run a build on
 * it; the certificate and key are private files, as a kubeconfig is for the deploy tasks.
 */
function remoteBuilder(addr, input) {
  if (!/^(tcp|unix):\/\/[^\s]+$/.test(addr)) {
    throw new TaskError("INVALID_PARAM", "buildkitHost is the address of a BuildKit daemon: tcp://host:port, such as tcp://buildkitd.build.svc:1234, or unix:///path/to/socket");
  }
  const hasCert = isSet(input.clientCertificate);
  const hasKey = isSet(input.clientKey);
  if (hasCert !== hasKey) {
    throw new TaskError("MISSING_PARAM", "clientCertificate and clientKey are given together");
  }
  const flags = [];
  const pem = (name, flag) => {
    if (!isSet(input[name])) return;
    if (!addr.startsWith("tcp://")) {
      throw new TaskError("INVALID_PARAM", `${name} is for a tcp:// buildkitHost`);
    }
    flags.push(flag, secretFile(`buildkit-${name}.pem`, String(input[name]).trim() + "\n"));
  };
  pem("caCertificate", "--tlscacert");
  pem("clientCertificate", "--tlscert");
  pem("clientKey", "--tlskey");
  log.sys(`Using the BuildKit daemon at ${addr}${hasCert ? " with a client certificate" : flags.length ? " over TLS" : ""}`);
  if (addr.startsWith("tcp://") && !flags.length) {
    log.warn("The connection to the BuildKit daemon is not encrypted or authenticated: give caCertificate, clientCertificate and clientKey for a daemon that requires them");
  }
  return { addr, flags, stop: async () => {} };
}

/**
 * Starts a BuildKit daemon in this pod for the one build, rootless: the task runs as an ordinary
 * user, and RootlessKit gives the daemon a user namespace in which it is root. Creating that
 * namespace is the one thing asked of the pod. Where it is refused, the reason says what to
 * change, or to use a daemon the operator runs.
 */
async function startBuilder(env) {
  const runtimeDir = process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : path.join(scratchDir(), "run");
  fs.mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  const addr = `unix://${runtimeDir}/buildkit/buildkitd.sock`;
  const logFile = path.join(scratchDir(), "buildkitd.log");
  const sink = fs.openSync(logFile, "a");
  const rootless = process.getuid?.() !== 0;
  // The daemon's layers and cache, on the pod's own disk and gone with it.
  const dataRoot = path.join(process.env.HOME || scratchDir(), ".local", "share", "buildkit");
  // --oci-worker-no-process-sandbox: Kubernetes cannot give the pod an unmasked /proc, so build
  // steps share this pod's PID namespace. A step can list the pod's processes and their
  // arguments and can signal them; it cannot read their environment or files, because they are
  // outside its user namespace. Hence no secret is ever an argument, here or to the daemon.
  const [command, args] = rootless
    ? ["rootlesskit", ["buildkitd", "--rootless", `--root=${dataRoot}`, "--oci-worker-no-process-sandbox", `--addr=${addr}`]]
    : ["buildkitd", [`--addr=${addr}`]];
  log.sys(`Starting a ${rootless ? "rootless " : ""}BuildKit daemon in this pod`);

  let exited = false;
  let failed = "";
  // BuildKit takes USER being set as the sign that it is not the system's daemon, and only then
  // keeps its lock and state under the runtime directory rather than /run and /var/lib.
  const child = spawn(command, args, { env: { ...env, XDG_RUNTIME_DIR: runtimeDir, USER: process.env.USER || userName() }, stdio: ["ignore", sink, sink], detached: true });
  child.on("error", (e) => {
    exited = true;
    failed = e.code === "ENOENT" ? `${command} is not in this image` : e.message;
  });
  child.on("exit", () => (exited = true));
  const stop = async () => {
    if (exited) return;
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      // Already gone.
    }
    for (let i = 0; i < 50 && !exited; i += 1) await sleep(100);
    if (!exited) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  };

  const waitMs = Number(process.env.BUILDER_START_MS ?? 30000);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline && !exited) {
    const probe = await exec("buildctl", ["--addr", addr, "debug", "workers"], { env, echo: false });
    if (probe.code === 0) return { addr, flags: [], stop };
    await sleep(Number(process.env.BUILDER_POLL_MS ?? 300));
  }
  const died = exited;
  await stop();
  // The daemon's own complaint says more than RootlessKit's report that its child exited.
  const daemonLog = fs.readFileSync(logFile, "utf8");
  const own = daemonLog.split("\n").find((line) => line.startsWith("buildkitd: "));
  const reason = failed || (own ? own.slice(0, 200) : "") || reasonFrom(daemonLog, died ? "the daemon exited" : `no answer after ${Math.round(waitMs / 1000)} seconds`);
  throw new TaskError(
    "BUILDER_UNAVAILABLE",
    `a BuildKit daemon could not be started in this pod: ${reason}. It needs a pod that may create a user namespace: a seccomp and AppArmor profile that allow unshare and mount, and privilege escalation not disabled. Where the cluster does not allow that, set buildkitHost to a BuildKit daemon the operator runs`,
  );
}

function userName() {
  try {
    return os.userInfo().username;
  } catch {
    return "flow";
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
