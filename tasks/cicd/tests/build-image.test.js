import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { fakeBin, runTask, tmpDir } from "./helpers.js";

const DIGEST = `sha256:${"cd".repeat(32)}`;
/**
 * A stand-in buildctl: answers the daemon probe, and for a build records its arguments, the
 * registry config it was pointed at and each secret file's mode and contents, then writes the
 * metadata a real build writes.
 */
const BUILDCTL = `if [ "$3" = debug ]; then exit \${FAKE_PROBE:-0}; fi
echo "ARGS $@" >> "$FAKE_LOG"
echo "ENV $(env | grep -c '^PARAM_')" >> "$FAKE_LOG"
if [ -n "$FAKE_TLS" ]; then for f in "$4" "$6" "$8"; do echo "TLS $(cat "$f") $(stat -c '%a' "$f" 2>/dev/null || stat -f '%Lp' "$f")" >> "$FAKE_LOG"; done; fi
mode() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }
echo "CONFIG $(cat "$DOCKER_CONFIG/config.json") $(mode "$DOCKER_CONFIG/config.json")" >> "$FAKE_LOG"
prev=
for a in "$@"; do
  if [ "$prev" = --secret ]; then f="\${a#*,src=}"; echo "SECRET \${a%%,*} $(cat "$f") $(mode "$f")" >> "$FAKE_LOG"; fi
  if [ "$prev" = --metadata-file ]; then printf '{"containerimage.digest":"${DIGEST}"}' > "$a"; fi
  prev="$a"
done
echo "#1 pushing with \${FAKE_ECHO:-nothing}" >&2
exit \${FAKE_EXIT:-0}`;
/** A stand-in RootlessKit: records that the daemon was asked for, then stays up as one would. */
const ROOTLESSKIT = `echo "DAEMON $@ USER=$USER PARAMS=$(env | grep -c '^PARAM_')" >> "$FAKE_LOG"
if [ -n "$FAKE_DAEMON_FAIL" ]; then echo "[rootlesskit:parent] error: failed to start the child: fork/exec /proc/self/exe: operation not permitted" >&2; exit 1; fi
exec sleep 30`;

function setup(files = { Dockerfile: "FROM scratch\n" }) {
  const workspace = tmpDir();
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(workspace, "repository", name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const log = path.join(tmpDir(), "calls.log");
  return { workspace, log, options: { workspace, fakeBin: fakeBin({ buildctl: BUILDCTL, rootlesskit: ROOTLESSKIT }), env: { FAKE_LOG: log, BUILDER_POLL_MS: "20" } } };
}
const lines = (log, prefix) =>
  fs
    .readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line.startsWith(prefix));
/** The value that follows each occurrence of a flag in the recorded build. */
const flag = (log, name) => {
  const args = lines(log, "ARGS")[0].split(" ");
  return args.flatMap((arg, i) => (arg === name ? [args[i + 1]] : []));
};

test("build-image builds and pushes every tag as one image, and reports the digest", async () => {
  const { workspace, log, options } = setup({ Dockerfile: "FROM scratch\n", "docker/Dockerfile.api": "FROM scratch\n" });
  const out = await runTask(
    "build-image",
    {
      image: "registry.example.com/team/app:1.2.3",
      additionalTags: "1.2, latest",
      dockerfile: "docker/Dockerfile.api",
      target: "runtime",
      platforms: "linux/amd64, linux/arm64",
      buildArgs: "VERSION=1.2.3\nNOTE=a, b = c",
      labels: "org.opencontainers.image.revision=abc123",
      cache: "registry.example.com/team/app:cache",
    },
    options,
  );
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.digest, DIGEST);
  assert.equal(out.results.image, `registry.example.com/team/app@${DIGEST}`);
  assert.deepEqual(JSON.parse(out.results.destinations), ["registry.example.com/team/app:1.2.3", "registry.example.com/team/app:1.2", "registry.example.com/team/app:latest"]);
  assert.equal(out.results.pushed, "true");

  const repo = path.join(workspace, "repository");
  assert.deepEqual(flag(log, "--local"), [`context=${repo}`, `dockerfile=${path.join(repo, "docker")}`]);
  const recorded = lines(log, "ARGS")[0];
  // Each value is one argument, whatever is in it: nothing is split, quoted or run by a shell.
  for (const expected of [
    "--opt filename=Dockerfile.api",
    "--opt target=runtime",
    "--opt platform=linux/amd64,linux/arm64",
    "--opt build-arg:VERSION=1.2.3",
    "--opt build-arg:NOTE=a, b = c",
    "--opt label:org.opencontainers.image.revision=abc123",
    "--import-cache type=registry,ref=registry.example.com/team/app:cache",
    "--export-cache type=registry,ref=registry.example.com/team/app:cache,mode=max",
    '--output type=image,"name=registry.example.com/team/app:1.2.3,registry.example.com/team/app:1.2,registry.example.com/team/app:latest",push=true',
  ]) {
    assert.ok(recorded.includes(expected), `${expected}\n in ${recorded}`);
  }
  // With no buildkitHost a rootless daemon is started for the build, and told who it runs as.
  const [daemon] = lines(log, "DAEMON");
  assert.match(daemon, /^DAEMON buildkitd --rootless --root=\S+ --oci-worker-no-process-sandbox --addr=unix:\/\/\S+buildkitd\.sock USER=\S+ PARAMS=0$/);
  assert.equal(flag(log, "--addr")[0], /--addr=(\S+)/.exec(daemon)[1]);
});

test("credentials and build secrets reach the builder in private files, never in arguments or the log", async () => {
  const { log, options } = setup();
  const out = await runTask(
    "build-image",
    {
      image: "team/app:1",
      username: "pusher",
      password: "pu5h-pa55word",
      registryCredentials: "# base images\nbase.example.com:5000 puller pu11 pa55 word\n",
      buildSecrets: "NPM_TOKEN=npm-s3cr3t\nGH=gh-s3cr3t",
    },
    { ...options, env: { ...options.env, FAKE_ECHO: "pu5h-pa55word npm-s3cr3t" } },
  );
  assert.equal(out.code, 0, out.stderr);
  const config = /^CONFIG (\{.*\}) (\d+)$/.exec(lines(log, "CONFIG")[0]);
  assert.deepEqual(JSON.parse(config[1]), {
    auths: {
      // A reference that names no registry is Docker Hub, under Docker Hub's own key.
      "https://index.docker.io/v1/": { auth: Buffer.from("pusher:pu5h-pa55word").toString("base64") },
      "base.example.com:5000": { auth: Buffer.from("puller:pu11 pa55 word").toString("base64") },
    },
  });
  assert.equal(config[2], "600");
  assert.deepEqual(lines(log, "SECRET"), ["SECRET id=NPM_TOKEN npm-s3cr3t 600", "SECRET id=GH gh-s3cr3t 600"]);
  const recorded = lines(log, "ARGS")[0];
  for (const secret of ["pu5h-pa55word", "npm-s3cr3t", "gh-s3cr3t", "pu11"]) {
    assert.ok(!recorded.includes(secret), "no secret is an argument");
  }
  // The builder printed two of them; the task's log has neither.
  assert.ok(!(out.stdout + out.stderr).includes("pu5h-pa55word") && !(out.stdout + out.stderr).includes("npm-s3cr3t"));
  assert.match(out.stderr, /pushing with \*\*\*\* \*\*\*\*/);
  // The default tag is latest, and the name is what was pushed.
  const bare = await runTask("build-image", { image: "registry.example.com/team/app" }, options);
  assert.deepEqual(JSON.parse(bare.results.destinations), ["registry.example.com/team/app:latest"]);
});

test("an SBOM and provenance are attached to the pushed image when asked for", async () => {
  const { log, options } = setup();
  const plain = await runTask("build-image", { image: "a/b:1" }, options);
  assert.equal(plain.results.attestations, "");
  assert.ok(!lines(log, "ARGS")[0].includes("attest:"), "nothing is attached unless asked for");
  fs.writeFileSync(log, "");

  const out = await runTask("build-image", { image: "a/b:1", sbom: "true", provenance: "max", sbomGenerator: "mirror.example.com/docker/buildkit-syft-scanner:stable-1" }, options);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.attestations, "sbom,provenance:max");
  const recorded = lines(log, "ARGS")[0];
  assert.ok(recorded.includes("--opt attest:sbom=generator=mirror.example.com/docker/buildkit-syft-scanner:stable-1 "));
  assert.ok(recorded.includes("--opt attest:provenance=mode=max "));
  fs.writeFileSync(log, "");
  const sbomOnly = await runTask("build-image", { image: "a/b:1", sbom: "true" }, options);
  assert.equal(sbomOnly.results.attestations, "sbom");
  assert.match(lines(log, "ARGS")[0], /--opt attest:sbom= /);

  for (const [params, reason] of [
    [{ push: "false", sbom: "true" }, /INVALID_PARAM - sbom and provenance are attached to the pushed image/],
    [{ image: "a/b:1", provenance: "full" }, /INVALID_PARAM - provenance must be one of none, min, max/],
    [{ image: "a/b:1", sbomGenerator: "x/y:1" }, /INVALID_PARAM - sbomGenerator is the image that writes the SBOM/],
    [{ image: "a/b:1", sbom: "true", sbomGenerator: "x,y" }, /INVALID_PARAM - sbomGenerator must be an image reference/],
  ]) {
    const bad = await runTask("build-image", params, options);
    assert.match(bad.stderr, reason);
  }
});

test("with buildkitHost the pod is only a client: no daemon is started in it", async () => {
  const { log, options } = setup();
  const out = await runTask("build-image", { image: "registry.example.com/team/app:1", buildkitHost: "tcp://buildkitd.build.svc:1234", tlsVerify: "false" }, options);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lines(log, "DAEMON"), []);
  assert.equal(flag(log, "--addr")[0], "tcp://buildkitd.build.svc:1234");
  assert.match(lines(log, "ARGS")[0], /push=true,registry\.insecure=true$/);
  assert.match(out.stdout, /not encrypted or authenticated/);
  // Only addresses this image can dial: nothing that would start ssh, kubectl or docker.
  for (const buildkitHost of ["--help", "ssh://user@host", "kube-pod://buildkitd", "docker-container://b"]) {
    const bad = await runTask("build-image", { image: "a/b:1", buildkitHost }, options);
    assert.match(bad.stderr, /INVALID_PARAM - buildkitHost/);
  }
});

test("a daemon that requires a client certificate is given one from private files", async () => {
  const { log, options } = setup();
  const tls = { caCertificate: "-----CA-----", clientCertificate: "-----CERT-----", clientKey: "-----KEY-s3cr3t-----" };
  const out = await runTask("build-image", { image: "registry.example.com/team/app:1", buildkitHost: "tcp://buildkitd.build.svc:1234", ...tls }, { ...options, env: { ...options.env, FAKE_TLS: "1" } });
  assert.equal(out.code, 0, out.stderr);
  const recorded = lines(log, "ARGS")[0];
  assert.match(recorded, /^ARGS --addr tcp:\/\/buildkitd\.build\.svc:1234 --tlscacert \S+caCertificate\.pem --tlscert \S+clientCertificate\.pem --tlskey \S+clientKey\.pem build /);
  assert.ok(!recorded.includes("s3cr3t"));
  assert.deepEqual(lines(log, "TLS"), ["TLS -----CA----- 600", "TLS -----CERT----- 600", "TLS -----KEY-s3cr3t----- 600"]);
  assert.doesNotMatch(out.stdout, /not encrypted/);
  for (const [params, reason] of [
    [{ clientCertificate: "c" }, /MISSING_PARAM - clientCertificate and clientKey/],
    [{ buildkitHost: "unix:///run/buildkit.sock", caCertificate: "c" }, /INVALID_PARAM - caCertificate is for a tcp/],
  ]) {
    const bad = await runTask("build-image", { image: "a/b:1", buildkitHost: "tcp://b:1", ...params }, options);
    assert.match(bad.stderr, reason);
  }
  const inPod = await runTask("build-image", { image: "a/b:1", clientKey: "k" }, options);
  assert.match(inPod.stderr, /INVALID_PARAM - clientKey is for a BuildKit daemon named in buildkitHost/);
});

test("the builder's programs are not given the task's params in their environment", async () => {
  const { log, options } = setup();
  const out = await runTask("build-image", { image: "a/b:1", username: "u", password: "pa55word-x" }, options);
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(lines(log, "ENV"), ["ENV 0"]);
  assert.match(lines(log, "DAEMON")[0], / PARAMS=0$/);
});

test("push off builds and discards, and needs no image", async () => {
  const { log, options } = setup();
  const out = await runTask("build-image", { push: "false" }, options);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.pushed, "false");
  assert.equal(out.results.digest, "");
  assert.equal(out.results.image, "");
  assert.equal(out.results.destinations, "[]");
  assert.ok(!lines(log, "ARGS")[0].includes("--output"));
  const missing = await runTask("build-image", {}, options);
  assert.match(missing.stderr, /MISSING_PARAM - image is required/);
});

test("a daemon the pod is not allowed to start says what the pod needs, and what to do instead", async () => {
  const { log, options } = setup();
  const out = await runTask("build-image", { image: "a/b:1" }, { ...options, env: { ...options.env, FAKE_DAEMON_FAIL: "1", FAKE_PROBE: "1" } });
  assert.equal(out.code, 1);
  assert.match(out.stderr, /BUILDER_UNAVAILABLE - .*operation not permitted\. It needs a pod that may create a user namespace.*set buildkitHost/);
  assert.deepEqual(lines(log, "ARGS"), [], "no build was attempted");
  // A daemon that never answers is given up on, and stopped.
  const silent = await runTask("build-image", { image: "a/b:1" }, { ...options, env: { ...options.env, FAKE_PROBE: "1", BUILDER_START_MS: "300" } });
  assert.match(silent.stderr, /BUILDER_UNAVAILABLE - .*no answer after/);
});

test("a failed build fails the task with the builder's reason, and bad params are refused before any build", async () => {
  const { log, options } = setup();
  const failed = await runTask("build-image", { image: "a/b:1" }, { ...options, env: { ...options.env, FAKE_EXIT: "1", FAKE_ECHO: "error: failed to solve: exit code: 3" } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /BUILD_FAILED - the build failed: .*failed to solve/);
  assert.equal(failed.results.digest, undefined);
  fs.writeFileSync(log, "");

  for (const [params, reason] of [
    [{ image: "a/b:1", path: "nowhere" }, /INVALID_PARAM - path/],
    [{ image: "a/b:1", dockerfile: "Dockerfile.missing" }, /INVALID_PARAM - dockerfile/],
    [{ image: "a/b@sha256:abc" }, /INVALID_PARAM - image is where to push/],
    [{ image: "a/b:1; rm -rf /" }, /INVALID_PARAM - image must be an image reference/],
    [{ image: "a/b:1", platforms: "linux" }, /INVALID_PARAM - platforms/],
    [{ image: "a/b:1", target: "--push" }, /INVALID_PARAM - target/],
    [{ image: "a/b:1", additionalTags: "bad tag" }, /INVALID_PARAM - additionalTags/],
    [{ image: "a/b:1", username: "u" }, /MISSING_PARAM - username and password/],
    [{ image: "a/b:1", registryCredentials: "just-a-host" }, /INVALID_PARAM - registryCredentials line 1/],
    [{ image: "a/b:1", buildSecrets: "a/b=x" }, /INVALID_PARAM - a buildSecrets key/],
    [{ image: "a/b:1", cache: "ref,mode=max" }, /INVALID_PARAM - cache/],
  ]) {
    const out = await runTask("build-image", params, options);
    assert.equal(out.code, 1, JSON.stringify(params));
    assert.match(out.stderr, reason);
  }
  assert.equal(fs.readFileSync(log, "utf8"), "", "nothing was started for a refused param");
});
