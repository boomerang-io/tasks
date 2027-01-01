import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { fakeBin, runTask, tmpDir } from "./helpers.js";
import { listResult } from "../lib/task.js";

const logFile = () => path.join(tmpDir(), "calls.log");
/** Records its arguments, and the contents of any file an argument or KUBECONFIG names. */
const RECORD = `echo "ARGS $@" >> "$FAKE_LOG"
[ -n "$KUBECONFIG" ] && echo "KUBECONFIG $(cat "$KUBECONFIG")" >> "$FAKE_LOG"
for a in "$@"; do f="\${a#*=}"; case "$f" in */task-cicd-*) [ -f "$f" ] && echo "FILE $(basename "$f") $(cat "$f")" >> "$FAKE_LOG";; esac; done`;

// ---- copy-image ----

/** Records its arguments and the registry config it was pointed at; answers `digest`. */
const CRANE = `echo "ARGS $@" >> "$FAKE_LOG"
echo "CONFIG $(cat "$DOCKER_CONFIG/config.json") $(stat -c '%a' "$DOCKER_CONFIG/config.json" 2>/dev/null || stat -f '%Lp' "$DOCKER_CONFIG/config.json")" >> "$FAKE_LOG"
if [ "$1" = digest ]; then echo sha256:abababababababababababababababababababababababababababababababab; fi`;
const DIGEST = "sha256:abababababababababababababababababababababababababababababababab";

test("copy-image copies every platform, with credentials in a private registry config, never in arguments", async () => {
  const log = logFile();
  const out = await runTask(
    "copy-image",
    {
      source: "docker://build.example.com:5000/team/app:1.2.3-7",
      destination: "registry.example.com/prod/app:1.2.3",
      sourceUsername: "builder",
      sourcePassword: "src-pa55word",
      destinationUsername: "deployer",
      destinationPassword: "dst-pa55word",
      additionalTags: "1.2, latest",
    },
    { fakeBin: fakeBin({ crane: CRANE }), env: { FAKE_LOG: log } },
  );
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.digest, DIGEST);
  assert.equal(out.results.destination, "registry.example.com/prod/app:1.2.3");
  assert.deepEqual(JSON.parse(out.results.destinations), ["registry.example.com/prod/app:1.2.3", "registry.example.com/prod/app:1.2", "registry.example.com/prod/app:latest"]);

  const calls = fs.readFileSync(log, "utf8");
  assert.deepEqual(
    calls.split("\n").filter((line) => line.startsWith("ARGS")),
    [
      // The source is resolved first and copied by digest, so what lands is what was resolved.
      "ARGS digest build.example.com:5000/team/app:1.2.3-7",
      `ARGS copy build.example.com:5000/team/app@${DIGEST} registry.example.com/prod/app:1.2.3`,
      "ARGS tag registry.example.com/prod/app:1.2.3 1.2",
      "ARGS tag registry.example.com/prod/app:1.2.3 latest",
    ],
  );
  const config = /^CONFIG (\{.*\}) (\d+)$/m.exec(calls);
  assert.deepEqual(JSON.parse(config[1]), {
    auths: {
      "build.example.com:5000": { auth: Buffer.from("builder:src-pa55word").toString("base64") },
      "registry.example.com": { auth: Buffer.from("deployer:dst-pa55word").toString("base64") },
    },
  });
  assert.equal(config[2], "600");
  assert.ok(!(out.stdout + out.stderr).includes("pa55word"));
});

test("copy-image: anonymous by default; one platform, no TLS verification and Docker Hub when asked", async () => {
  const log = logFile();
  const out = await runTask(
    "copy-image",
    { source: "a.example.com/x/app:1", destination: "acme/app:1", tlsVerify: "false", platform: "linux/amd64", destinationUsername: "acme", destinationPassword: "hub-pa55word" },
    { fakeBin: fakeBin({ crane: CRANE }), env: { FAKE_LOG: log } },
  );
  assert.equal(out.code, 0, out.stderr);
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(calls.includes("ARGS copy a.example.com/x/app:1 acme/app:1 --insecure --platform linux/amd64\n"));
  // One platform's manifest has its own digest, read where it landed.
  assert.ok(calls.includes("ARGS digest acme/app:1 --insecure --platform linux/amd64\n"));
  assert.ok(!calls.includes("ARGS digest a.example.com"));
  assert.deepEqual(Object.keys(JSON.parse(/^CONFIG (\{.*\}) /m.exec(calls)[1]).auths), ["https://index.docker.io/v1/"]);

  const anonymous = logFile();
  await runTask("copy-image", { source: "a.example.com/x/app:1", destination: "b.example.com/y/app:1" }, { fakeBin: fakeBin({ crane: CRANE }), env: { FAKE_LOG: anonymous } });
  assert.ok(fs.readFileSync(anonymous, "utf8").includes('CONFIG {"auths":{}}'));
});

test("copy-image refuses what is not an image reference, and reports a failed copy", async () => {
  const env = { FAKE_LOG: logFile() };
  const bad = await runTask("copy-image", { source: "--insecure", destination: "b.example.com/y/app:1" }, { fakeBin: fakeBin({ crane: CRANE }), env });
  assert.match(bad.stderr, /INVALID_PARAM/);
  const half = await runTask("copy-image", { source: "a.example.com/x/app:1", destination: "b.example.com/y/app:1", destinationUsername: "u" }, { fakeBin: fakeBin({ crane: CRANE }), env });
  assert.match(half.stderr, /MISSING_PARAM/);
  const clash = await runTask(
    "copy-image",
    { source: "r.example.com/a/app:1", destination: "r.example.com/b/app:1", sourceUsername: "a", sourcePassword: "one-pa55", destinationUsername: "b", destinationPassword: "two-pa55" },
    { fakeBin: fakeBin({ crane: CRANE }), env },
  );
  assert.match(clash.stderr, /INVALID_PARAM.*same registry/);
  const failed = await runTask(
    "copy-image",
    { source: "a.example.com/x/app:1", destination: "b.example.com/y/app:1" },
    { fakeBin: fakeBin({ crane: "echo 'Error: GET https://a.example.com/v2/x/app/manifests/1: UNAUTHORIZED: authentication required' >&2; exit 1" }) },
  );
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /COPY_FAILED.*UNAUTHORIZED/);
});

// ---- kubectl-apply ----

test("kubectl-apply applies files and an inline manifest in one call, then waits for rollouts", async () => {
  const log = logFile();
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "repository", "k8s"), { recursive: true });
  fs.writeFileSync(path.join(workspace, "repository", "k8s", "deploy.yaml"), "kind: Deployment\n");
  const bin = fakeBin({ kubectl: `${RECORD}\nif [ "$1" = apply ]; then echo deployment.apps/api; echo service/api; fi` });
  const out = await runTask(
    "kubectl-apply",
    {
      files: "repository/k8s/deploy.yaml",
      manifest: "kind: ConfigMap\n",
      namespace: "prod",
      waitFor: "deployment/api",
      timeoutSeconds: "90",
      server: "https://k8s.example.com:6443",
      token: "sa-t0ken-value",
      caCertificate: "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----",
    },
    { workspace, fakeBin: bin, env: { FAKE_LOG: log } },
  );
  assert.equal(out.code, 0, out.stderr);
  assert.equal(out.results.count, "2");
  assert.deepEqual(JSON.parse(out.results.resources), ["deployment.apps/api", "service/api"]);
  const calls = fs.readFileSync(log, "utf8");
  assert.match(calls, new RegExp(`ARGS apply -f ${path.join(workspace, "repository/k8s/deploy.yaml")} -f \\S+manifest\\.yaml --namespace prod --dry-run=none -o name`));
  assert.ok(calls.includes("ARGS rollout status deployment/api --namespace prod --timeout=90s"));
  const kubeconfig = JSON.parse(/^KUBECONFIG (.*)$/m.exec(calls)[1]);
  assert.equal(kubeconfig.clusters[0].cluster.server, "https://k8s.example.com:6443");
  assert.equal(kubeconfig.users[0].user.token, "sa-t0ken-value");
  assert.ok(Buffer.from(kubeconfig.clusters[0].cluster["certificate-authority-data"], "base64").toString().includes("BEGIN CERTIFICATE"));
  assert.ok(!(out.stdout + out.stderr).includes("sa-t0ken-value"));
});

test("kubectl-apply: a dry run does not wait; a kubeconfig is used as given; failures have reasons", async () => {
  const log = logFile();
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "overlay"));
  const bin = fakeBin({ kubectl: RECORD });
  const dry = await runTask("kubectl-apply", { kustomize: "overlay", dryRun: "server", waitFor: "deployment/api", kubeconfig: "apiVersion: v1\nkind: Config\n" }, { workspace, fakeBin: bin, env: { FAKE_LOG: log } });
  assert.equal(dry.code, 0, dry.stderr);
  const calls = fs.readFileSync(log, "utf8");
  assert.match(calls, /ARGS apply -k \S+overlay --dry-run=server -o name/);
  assert.ok(!calls.includes("rollout"));
  assert.ok(calls.includes("KUBECONFIG apiVersion: v1"));

  const none = await runTask("kubectl-apply", {}, { fakeBin: bin, env: { FAKE_LOG: log } });
  assert.match(none.stderr, /MISSING_PARAM/);
  const missing = await runTask("kubectl-apply", { files: "nope.yaml" }, { fakeBin: bin, env: { FAKE_LOG: log } });
  assert.match(missing.stderr, /FILE_NOT_READABLE/);
  const both = await runTask("kubectl-apply", { manifest: "a: b", server: "https://k", kubeconfig: "x", token: "abcdef" }, { fakeBin: bin, env: { FAKE_LOG: log } });
  assert.match(both.stderr, /INVALID_PARAM/);
  const http = await runTask("kubectl-apply", { manifest: "a: b", server: "http://k8s.example.com", token: "abcdef" }, { fakeBin: bin, env: { FAKE_LOG: log } });
  assert.match(http.stderr, /INVALID_PARAM.*https/);
  // What was applied is reported even when a rollout then fails.
  const stuck = fakeBin({ kubectl: `if [ "$1" = apply ]; then echo deployment.apps/api; else echo 'error: timed out waiting for the condition' >&2; exit 1; fi` });
  const rollout = await runTask("kubectl-apply", { manifest: "a: b", waitFor: "deployment/api" }, { fakeBin: stuck });
  assert.equal(rollout.code, 1);
  assert.match(rollout.stderr, /ROLLOUT_FAILED/);
  assert.equal(rollout.results.count, "1");
  const refused = await runTask("kubectl-apply", { manifest: "a: b" }, { fakeBin: fakeBin({ kubectl: "echo 'error: You must be logged in to the server (Unauthorized)' >&2; exit 1" }) });
  assert.match(refused.stderr, /APPLY_FAILED.*Unauthorized/);
});

// ---- helm-upgrade ----

const HELM = (extra = "") => `${RECORD}
case "$1" in
  version) echo "\${FAKE_HELM_VERSION:-v3.16.2+g13654a5}";;
  status) ${extra || "exit 1"};;
  upgrade) echo '{"name":"api","namespace":"prod","version":4,"info":{"status":"deployed"},"chart":{"metadata":{"version":"2.3.1","appVersion":"1.2.3"}}}';;
  repo|registry) cat > /dev/null;;
esac`;

test("helm-upgrade installs or upgrades a repository chart with values, sets and a rollback", async () => {
  const log = logFile();
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "repository"));
  fs.writeFileSync(path.join(workspace, "repository", "values-prod.yaml"), "replicas: 3\n");
  const out = await runTask(
    "helm-upgrade",
    {
      release: "api",
      chart: "acme/api",
      repoUrl: "https://charts.example.com",
      repoUsername: "reader",
      repoPassword: "ch4rt-pa55",
      version: "2.3.1",
      namespace: "prod",
      createNamespace: "true",
      reuseValues: "true",
      rollbackOnFailure: "true",
      timeoutSeconds: "120",
      valuesFiles: "repository/values-prod.yaml",
      values: "image:\n  pullPolicy: Always\n",
      set: "image.tag=1.2.3\ndb.password=s3cr3t-db",
    },
    { workspace, fakeBin: fakeBin({ helm: HELM() }), env: { FAKE_LOG: log } },
  );
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(
    [out.results.release, out.results.namespace, out.results.revision, out.results.status, out.results.chartVersion, out.results.appVersion],
    ["api", "prod", "4", "deployed", "2.3.1", "1.2.3"],
  );
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(calls.includes("ARGS repo add target https://charts.example.com --username reader --password-stdin"));
  assert.match(
    calls,
    new RegExp(
      `ARGS upgrade api target/api --namespace prod --timeout=120s -o json --install --create-namespace --version 2\\.3\\.1 --reuse-values --wait --atomic --values ${path.join(workspace, "repository/values-prod.yaml")} --values \\S+values\\.yaml --set image\\.tag=1\\.2\\.3 --set db\\.password=s3cr3t-db`,
    ),
  );
  assert.ok(!calls.includes("ch4rt-pa55"), "the repository password is never an argument");
  assert.ok(!(out.stdout + out.stderr).includes("s3cr3t-db"));
});

test("helm-upgrade: an OCI chart logs in to its registry; Helm 4 gets its own rollback flag", async () => {
  const log = logFile();
  const out = await runTask(
    "helm-upgrade",
    { release: "api", chart: "oci://ghcr.io/acme/charts/api", repoUsername: "u", repoPassword: "oci-pa55word", rollbackOnFailure: "true", wait: "false", install: "false" },
    { fakeBin: fakeBin({ helm: HELM() }), env: { FAKE_LOG: log, FAKE_HELM_VERSION: "v4.0.1+gabc" } },
  );
  assert.equal(out.code, 0, out.stderr);
  const calls = fs.readFileSync(log, "utf8");
  assert.ok(calls.includes("ARGS registry login ghcr.io --username u --password-stdin"));
  assert.ok(calls.includes("ARGS upgrade api oci://ghcr.io/acme/charts/api --timeout=300s -o json --rollback-on-failure\n"));
});

test("helm-upgrade waits out a release another run left pending", async () => {
  const log = logFile();
  const counter = path.join(tmpDir(), "n");
  const pendingTwice = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; if [ $n -lt 2 ]; then echo '{"info":{"status":"pending-upgrade"}}'; else echo '{"info":{"status":"deployed"}}'; fi`;
  const workspace = tmpDir();
  fs.mkdirSync(path.join(workspace, "chart"));
  const out = await runTask("helm-upgrade", { release: "api", chart: "chart" }, { workspace, fakeBin: fakeBin({ helm: HELM(pendingTwice) }), env: { FAKE_LOG: log, HELM_PENDING_POLL_MS: "20" } });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(fs.readFileSync(counter, "utf8").trim(), "3");
  assert.equal((out.stdout.match(/pending-upgrade; waiting/g) ?? []).length, 2);
  assert.ok(fs.readFileSync(log, "utf8").includes(`ARGS upgrade api ${path.join(workspace, "chart")} `));
});

test("helm-upgrade failures have reasons the author can act on", async () => {
  const env = { FAKE_LOG: logFile() };
  const name = await runTask("helm-upgrade", { release: "Not_A_Name", chart: "x" }, { fakeBin: fakeBin({ helm: HELM() }), env });
  assert.match(name.stderr, /INVALID_PARAM/);
  const chart = await runTask("helm-upgrade", { release: "api", chart: "no/such-chart" }, { fakeBin: fakeBin({ helm: HELM() }), env });
  assert.match(chart.stderr, /FILE_NOT_READABLE/);
  const failing = HELM().replace(/upgrade\) .*;;/, `upgrade) echo 'Error: UPGRADE FAILED: timed out waiting for the condition' >&2; exit 1;;`);
  const failed = await runTask("helm-upgrade", { release: "api", chart: "oci://ghcr.io/acme/api" }, { fakeBin: fakeBin({ helm: failing }), env });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /UPGRADE_FAILED.*timed out waiting/);
  // Helm can quote a --set value back in its error; it is masked there too.
  const echoing = HELM().replace(/upgrade\) .*;;/, `upgrade) echo 'Error: failed parsing --set data: key "s3cr3t-db" has no value' >&2; exit 1;;`);
  const masked = await runTask("helm-upgrade", { release: "api", chart: "oci://ghcr.io/acme/api", set: "db.password=s3cr3t-db" }, { fakeBin: fakeBin({ helm: echoing }), env });
  assert.equal(masked.code, 1);
  assert.ok(!masked.stderr.includes("s3cr3t-db") && masked.stderr.includes("****"));
});

test("a list result keeps what fits once encoded, so a long list cannot lose every result", () => {
  assert.equal(listResult(["a/b:1", "a/b:2"]), '["a/b:1","a/b:2"]');
  assert.equal(listResult([]), "[]");
  // Forty tags of a long repository are over any budget raw; what is kept is a whole, valid list
  // from the first item, and its size as it travels (quotes escaped) is inside the budget.
  const many = Array.from({ length: 40 }, (_, i) => `registry.example.com/${"team/".repeat(30)}app:tag-${i}`);
  const kept = JSON.parse(listResult(many));
  assert.ok(kept.length > 0 && kept.length < many.length);
  assert.deepEqual(kept, many.slice(0, kept.length));
  assert.ok(Buffer.byteLength(JSON.stringify(listResult(many))) <= 2048);
  // Quotes and backslashes cost two bytes each on the way: counted, not assumed away.
  const quoted = Array.from({ length: 300 }, (_, i) => `n"${i}\\`);
  assert.ok(Buffer.byteLength(JSON.stringify(listResult(quoted))) <= 2048);
});
