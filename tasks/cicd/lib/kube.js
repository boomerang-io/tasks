import { TaskError, isSet, secretFile, asBoolean } from "./task.js";

/**
 * The cluster a deploy command talks to, from the params helm-upgrade and kubectl-apply share:
 *
 * - `kubeconfig`: a whole kubeconfig, as text; or
 * - `server` and `token` (with `caCertificate`, or `insecureSkipTlsVerify`): one cluster, one
 *   bearer token, assembled into a kubeconfig here; or
 * - neither: whatever the pod itself is allowed to do (its service account).
 *
 * Returns the environment for the child program and the secrets to mask from its output. The
 * kubeconfig is a file only this run can read, removed when the task exits.
 */
export function kubeEnv(input) {
  const env = { ...process.env };
  const secrets = [];

  if (isSet(input.kubeconfig)) {
    if (isSet(input.server) || isSet(input.token)) {
      throw new TaskError("INVALID_PARAM", "give kubeconfig, or server and token, not both");
    }
    env.KUBECONFIG = secretFile("kubeconfig", String(input.kubeconfig));
    return { env, secrets };
  }

  if (isSet(input.server) || isSet(input.token)) {
    if (!isSet(input.server) || !isSet(input.token)) {
      throw new TaskError("MISSING_PARAM", "server and token are given together");
    }
    const server = String(input.server).trim();
    if (!/^https?:\/\//i.test(server)) {
      throw new TaskError("INVALID_PARAM", "server must be the cluster API's https:// URL");
    }
    const token = String(input.token).trim();
    const insecure = asBoolean("insecureSkipTlsVerify", input.insecureSkipTlsVerify, false);
    const cluster = { server };
    if (isSet(input.caCertificate)) {
      cluster["certificate-authority-data"] = Buffer.from(String(input.caCertificate).trim() + "\n").toString("base64");
    } else if (insecure) {
      cluster["insecure-skip-tls-verify"] = true;
    }
    // JSON is YAML, so no YAML writer is needed.
    const config = {
      apiVersion: "v1",
      kind: "Config",
      clusters: [{ name: "target", cluster }],
      users: [{ name: "task", user: { token } }],
      contexts: [{ name: "target", context: { cluster: "target", user: "task" } }],
      "current-context": "target",
    };
    env.KUBECONFIG = secretFile("kubeconfig", JSON.stringify(config));
    secrets.push(token);
  }

  return { env, secrets };
}

/** A Kubernetes name as an argument: a namespace, a release. */
export function kubeName(name, value) {
  const text = String(value).trim();
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(text)) {
    throw new TaskError("INVALID_PARAM", `${name} must be a Kubernetes name: lower-case letters, digits, '-' and '.'`);
  }
  return text;
}
