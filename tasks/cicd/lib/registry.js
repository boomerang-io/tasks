import fs from "fs";
import path from "path";
import { TaskError, scratchDir } from "./task.js";

// What copy-image and build-image share: image references, and a registry config only this run
// can read, which is how a credential reaches crane or BuildKit without being an argument.

/** registry/path/name:tag or @digest, without a transport prefix. */
export function imageRef(name, raw) {
  const value = String(raw).trim().replace(/^docker:\/\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(value)) {
    throw new TaskError("INVALID_PARAM", `${name} must be an image reference such as registry.example.com/team/app:1.2.3`);
  }
  return value;
}

/** A tag on its own: the part after the colon. */
export function imageTag(name, raw) {
  const tag = String(raw).trim();
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) {
    throw new TaskError("INVALID_PARAM", `${name} holds a value that is not a valid image tag`);
  }
  return tag;
}

/** The registry a reference is on: its host[:port], or "" when it names none (Docker Hub). */
export function registryOf(ref) {
  const first = ref.split("/")[0];
  const isRegistry = ref.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  return isRegistry ? first : "";
}

/**
 * The key a registry's credentials go under in a registry config: its host[:port], or Docker
 * Hub's own key when the reference names no registry (team/app:1) or names Docker Hub.
 */
export function authKey(ref) {
  const host = registryOf(ref);
  if (!host || ["docker.io", "index.docker.io", "registry-1.docker.io"].includes(host)) {
    return "https://index.docker.io/v1/";
  }
  return host;
}

/** A reference without its tag or digest. */
export function repositoryOf(ref) {
  const noDigest = ref.split("@")[0];
  const slash = noDigest.lastIndexOf("/");
  const colon = noDigest.lastIndexOf(":");
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

/** The base64 "auth" of a username and password, as a registry config holds it. */
export function basicAuth(username, password) {
  return Buffer.from(`${String(username).trim()}:${String(password)}`).toString("base64");
}

/** Writes { auths } as config.json in a private directory; returns the directory for DOCKER_CONFIG. */
export function writeDockerConfig(auths) {
  const dir = path.join(scratchDir(), "docker");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ auths }), { mode: 0o600 });
  return dir;
}
