import crypto from "crypto";
import fs from "fs";
import path from "path";

/**
 * End-of-life matching against endoflife.date's product data, offline.
 *
 * The image carries one file, the API's `products/full` document, downloaded when the image was
 * built. Each product in it lists the packages it is known as (purl identifiers) and its release
 * cycles with their end-of-life dates. A component is matched to a product by its purl, then to
 * the cycle its version belongs to; it is reported when that cycle's end-of-life date has passed.
 *
 * xeol did this job until its database host went away (xeol-io/xeol#607). The report keeps xeol's
 * shape - { matches: [{ Cycle, Artifact }] } - so a reader written for xeol's reads this one.
 */

/** Image names endoflife.date files under another product name and gives no docker identifier for. */
const IMAGE_PRODUCTS = {
  alpine: "alpine-linux",
  amazonlinux: "amazon-linux",
  almalinux: "almalinux",
  rockylinux: "rocky-linux",
  centos: "centos",
  fedora: "fedora",
  debian: "debian",
  ubuntu: "ubuntu",
  node: "nodejs",
  openjdk: "oracle-jdk",
  "eclipse-temurin": "eclipse-temurin",
  dotnet: "dotnet",
};

export function loadEolData(file) {
  const raw = fs.readFileSync(file);
  const document = JSON.parse(raw.toString("utf8"));
  const products = Array.isArray(document.result) ? document.result : [];
  const byPurl = new Map();
  const byName = new Map();
  for (const product of products) {
    byName.set(product.name, product);
    for (const alias of product.aliases ?? []) {
      if (!byName.has(alias)) byName.set(alias, product);
    }
    for (const identifier of product.identifiers ?? []) {
      if (identifier.type === "purl") byPurl.set(purlKey(identifier.id), product);
    }
  }
  return {
    byPurl,
    byName,
    count: products.length,
    provenance: {
      built: document.generated_at ?? null,
      schema: document.schema_version ?? null,
      checksum: `sha256:${crypto.createHash("sha256").update(raw).digest("hex")}`,
    },
  };
}

/** A purl without its version, qualifiers or subpath, decoded and lower-cased: what identifies the package. */
export function purlKey(purl) {
  const bare = String(purl).split("#")[0].split("?")[0];
  const at = bare.lastIndexOf("@");
  const slash = bare.lastIndexOf("/");
  const name = at > slash ? bare.slice(0, at) : bare;
  try {
    return decodeURIComponent(name).toLowerCase();
  } catch {
    return name.toLowerCase();
  }
}

/**
 * The cycle a version belongs to: the release whose name is the version, or the longest one that
 * is a prefix of it at a dot (log4j 2.12.4 is cycle "2.12", 2.17.1 is cycle "2").
 */
export function cycleOf(product, version) {
  const clean = String(version ?? "")
    .trim()
    .replace(/^[0-9]+:/, "")
    .replace(/^v/i, "");
  if (clean === "") return undefined;
  let best;
  for (const release of product.releases ?? []) {
    const name = String(release.name);
    if (clean === name || clean.startsWith(`${name}.`) || clean.startsWith(`${name}-`) || clean.startsWith(`${name}_`)) {
      if (!best || name.length > String(best.name).length) best = release;
    }
  }
  return best;
}

/** End of life as of `today` (YYYY-MM-DD): by the cycle's date when it has one, else by its flag. */
export function isEol(release, today) {
  if (typeof release.eolFrom === "string" && release.eolFrom !== "") {
    return release.eolFrom <= today;
  }
  return release.isEol === true;
}

/**
 * The end-of-life components among `components` ({ name, version, purl }), as xeol-shaped matches.
 * A component no product claims, or whose version fits no cycle, is not a match and not an error:
 * the data says nothing about it.
 */
export function matchEol(data, components, today = new Date().toISOString().slice(0, 10)) {
  const matches = [];
  const seen = new Set();
  let recognised = 0;
  for (const component of components) {
    if (!component?.purl) continue;
    const product = productFor(data, component.purl);
    if (!product) continue;
    const release = cycleOf(product, component.version);
    if (!release) continue;
    recognised += 1;
    if (!isEol(release, today)) continue;
    const key = `${product.name}|${release.name}|${purlKey(component.purl)}|${component.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matches.push({
      Cycle: {
        ProductName: product.label ?? product.name,
        ProductSlug: product.name,
        ReleaseCycle: String(release.name),
        Eol: release.eolFrom ?? "",
        EolBool: true,
        Lts: release.ltsFrom ?? "",
        LtsBool: release.isLts === true,
        LatestRelease: release.latest?.name ?? "",
        LatestReleaseDate: release.latest?.date ?? "",
        ReleaseDate: release.releaseDate ?? "",
      },
      Artifact: {
        name: component.name ?? "",
        version: String(component.version ?? ""),
        type: component.type ?? "",
        purl: component.purl,
        locations: component.locations ?? [],
      },
    });
  }
  return { matches, recognised };
}

function productFor(data, purl) {
  const key = purlKey(purl);
  const direct = data.byPurl.get(key);
  if (direct) return direct;
  // A container image the data has no docker identifier for: by the image's own name.
  const image = /^pkg:(?:docker|oci)\/(?:.*\/)?([^/]+)$/.exec(key)?.[1];
  if (image) {
    return data.byPurl.get(`pkg:docker/library/${image}`) ?? data.byName.get(IMAGE_PRODUCTS[image] ?? image);
  }
  return undefined;
}

/**
 * Base images named by FROM lines, as components. syft's directory scan does not read a
 * Dockerfile, and the base image is the first thing in a repository to reach end of life.
 * Stages, build arguments and `scratch` are not images; a tag's variant suffix (-alpine, -slim)
 * is not part of its version.
 */
export function baseImages(scanDir, repoRoot, limit = 20) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 3 || found.length >= limit) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", ".git", "vendor"].includes(entry.name)) walk(full, depth + 1);
      } else if (entry.isFile() && /^(Dockerfile|Containerfile)/.test(entry.name) && found.length < limit) {
        readFrom(full, repoRoot, found);
      }
    }
  };
  walk(scanDir, 0);
  return found.slice(0, limit);
}

function readFrom(file, repoRoot, found) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return;
  }
  const stages = new Set();
  text.split("\n").forEach((line, index) => {
    const from = /^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/i.exec(line);
    if (!from) return;
    const image = from[1];
    if (from[2]) stages.add(from[2].toLowerCase());
    if (image === "scratch" || image.includes("$") || stages.has(image.toLowerCase())) return;
    const noDigest = image.split("@")[0];
    const slash = noDigest.lastIndexOf("/");
    const colon = noDigest.lastIndexOf(":");
    const repository = colon > slash ? noDigest.slice(0, colon) : noDigest;
    const tag = colon > slash ? noDigest.slice(colon + 1) : "";
    const version = tag.split("-")[0];
    if (!/^[0-9]/.test(version)) return;
    // Docker Hub's official images are library/<name>; a registry host is not part of the name.
    const parts = repository.split("/");
    if (parts.length > 1 && /[.:]/.test(parts[0])) parts.shift();
    const name = parts.length === 1 ? `library/${parts[0]}` : parts.join("/");
    found.push({
      type: "container",
      name: repository,
      version,
      purl: `pkg:docker/${name}@${version}`,
      locations: [{ path: `${path.relative(repoRoot, file)}#L${index + 1}` }],
    });
  });
}
