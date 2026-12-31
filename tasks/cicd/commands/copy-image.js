import path from "path";
import fs from "fs";
import {
  TaskError,
  asBoolean,
  asList,
  exec,
  isSet,
  log,
  readParams,
  reasonFrom,
  requireParam,
  scratchDir,
  setResults,
} from "../lib/task.js";

/**
 * copy-image: a container image copied from one registry to another with crane - the promotion
 * step of a release, with no daemon and no pull to disk, and the digest unchanged.
 *
 * The uplift of the CICD worker's containerregistry.sh, which used skopeo. What changes: both
 * images are whole references rather than seven positional parts; credentials are in a registry
 * config only this run can read, not arguments any process on the node can list; TLS is verified
 * unless a param turns it off; and every platform of a multi-platform image is copied.
 */
export async function run() {
  const input = readParams();

  const source = imageRef("source", requireParam("source", input.source));
  const destination = imageRef("destination", requireParam("destination", input.destination));
  const tlsVerify = asBoolean("tlsVerify", input.tlsVerify, true);
  const platform = isSet(input.platform) ? String(input.platform).trim() : "";
  if (platform && !/^[a-z0-9]+\/[a-z0-9]+(\/[a-z0-9]+)?$/.test(platform)) {
    throw new TaskError("INVALID_PARAM", "platform is os/arch, such as linux/amd64; blank copies every platform");
  }
  const additionalTags = asList(input.additionalTags).map((tag) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) {
      throw new TaskError("INVALID_PARAM", "additionalTags holds a value that is not a valid image tag");
    }
    return tag;
  });

  // One registry config for the run, holding the credentials for each side under its own host.
  const secrets = [];
  const auths = {};
  for (const [param, ref] of [
    ["source", source],
    ["destination", destination],
  ]) {
    const username = input[`${param}Username`];
    const password = input[`${param}Password`];
    if (!isSet(username) && !isSet(password)) continue;
    if (!isSet(username) || !isSet(password)) {
      throw new TaskError("MISSING_PARAM", `${param}Username and ${param}Password are given together`);
    }
    const auth = Buffer.from(`${String(username).trim()}:${String(password)}`).toString("base64");
    secrets.push(String(password), auth);
    const key = authKey(ref);
    if (auths[key] && auths[key].auth !== auth) {
      throw new TaskError("INVALID_PARAM", "source and destination are on the same registry, which takes one set of credentials");
    }
    auths[key] = { auth };
  }
  const dockerConfig = path.join(scratchDir(), "docker");
  fs.mkdirSync(dockerConfig, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dockerConfig, "config.json"), JSON.stringify({ auths }), { mode: 0o600 });
  const env = { ...process.env, DOCKER_CONFIG: dockerConfig };

  const flags = [...(tlsVerify ? [] : ["--insecure"]), ...(platform ? ["--platform", platform] : [])];
  const crane = async (args, what, echo = true) => {
    const out = await exec("crane", [...args, ...flags], { env, secrets, echo });
    if (out.code !== 0) {
      throw new TaskError("COPY_FAILED", `crane could not ${what}: ${reasonFrom(out.stderr)}`);
    }
    return out;
  };

  // Every platform: the source is resolved to its digest first and copied by that digest, so
  // what lands is exactly what was resolved even if the source tag moves meanwhile, and the digest
  // reported is the one copied. One platform: the manifest copied is that platform's own, so its
  // digest is read where it landed.
  let digest = "";
  let from = source;
  if (!platform) {
    digest = (await crane(["digest", source], `read the digest of ${source}`, false)).stdout.trim();
    if (/^sha256:[0-9a-f]{64}$/.test(digest)) from = `${repositoryOf(source)}@${digest}`;
  }
  log.sys(`Copying ${source} to ${destination}${platform ? ` (${platform})` : ` (every platform, ${digest})`}`);
  await crane(["copy", from, destination], `copy ${source} to ${destination}`);
  if (platform) {
    digest = (await crane(["digest", destination], `read the digest of ${destination}`, false)).stdout.trim();
  }

  // Further tags name the manifest that is now at the destination, so they cannot differ from it.
  const repository = repositoryOf(destination);
  const tagged = [destination];
  for (const tag of additionalTags) {
    await crane(["tag", destination, tag], `tag ${destination} as ${tag}`);
    tagged.push(`${repository}:${tag}`);
  }

  await setResults({ digest, destination, destinations: JSON.stringify(tagged) });
  log.good(`Copied ${source} to ${tagged.join(", ")} (${digest})`);
}

/** registry/path/name:tag or @digest, without a transport prefix. */
function imageRef(name, raw) {
  const value = String(raw).trim().replace(/^docker:\/\//, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(value)) {
    throw new TaskError("INVALID_PARAM", `${name} must be an image reference such as registry.example.com/team/app:1.2.3`);
  }
  return value;
}

/**
 * The key a reference's credentials go under in a registry config: its host[:port], or Docker
 * Hub's own key when the reference names no registry (team/app:1) or names Docker Hub.
 */
function authKey(ref) {
  const first = ref.split("/")[0];
  const isRegistry = ref.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  if (!isRegistry || ["docker.io", "index.docker.io", "registry-1.docker.io"].includes(first)) {
    return "https://index.docker.io/v1/";
  }
  return first;
}

/** A reference without its tag or digest. */
function repositoryOf(ref) {
  const noDigest = ref.split("@")[0];
  const slash = noDigest.lastIndexOf("/");
  const colon = noDigest.lastIndexOf(":");
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}
