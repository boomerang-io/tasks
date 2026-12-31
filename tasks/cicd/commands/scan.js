import crypto from "crypto";
import fs from "fs";
import path from "path";
import { declaredOnly, unreadManifests } from "../lib/coverage.js";
import { baseImages, loadEolData, matchEol } from "../lib/eol.js";
import { authKey, basicAuth, imageRef, writeDockerConfig } from "../lib/registry.js";
import {
  TaskError,
  asBoolean,
  asChoice,
  asList,
  exec,
  isSet,
  log,
  readParams,
  reasonFrom,
  scratchDir,
  setResults,
  workspacePath,
} from "../lib/task.js";

/**
 * scan: what a checkout, or a container image in a registry, is made of and what is known about it - a CycloneDX SBOM (syft), known
 * vulnerabilities (grype), end-of-life components (endoflife.date) and OSV advisories including malicious
 * packages (osv-scanner) - written as files on the run workspace, with the counts as results.
 *
 * Every scanner reads the one SBOM and its own database baked into the image, so a scan needs no
 * network. The rule the results keep: a scanner that did not run is never reported as a scanner
 * that found nothing. Its counts are left empty, its file is not written, and `toolsNotRun` says
 * why. The task itself fails only when there is nothing to scan.
 */

const SCANNERS = ["grype", "eol", "osv"];
const SEVERITIES = ["critical", "high", "medium", "low"];
const BASE_IMAGE_LIMIT = 20;
const ARTIFACTS = ["sbom.cdx.json", "vulnerabilities.json", "eol.json", "osv.json", "malicious.json"];

export async function run() {
  const input = readParams();

  const repo = workspacePath(isSet(input.path) ? input.path : "repository");
  const rootDirectory = isSet(input.rootDirectory) ? String(input.rootDirectory).trim().replace(/^\/+|\/+$/g, "") : "";
  const outDir = workspacePath(isSet(input.outDir) ? input.outDir : "scan");
  const givenSbom = isSet(input.sbom) ? workspacePath(input.sbom) : undefined;
  const image = isSet(input.image) ? imageRef("image", input.image) : "";
  if (image && givenSbom) {
    throw new TaskError("INVALID_PARAM", "image and sbom are two things to scan; give one");
  }
  if (!image && ["username", "password", "platform"].some((name) => isSet(input[name]))) {
    throw new TaskError("INVALID_PARAM", "username, password and platform are for an image");
  }
  const platform = isSet(input.platform) ? String(input.platform).trim() : "";
  if (platform && !/^[a-z0-9]+\/[a-z0-9]+(\/[a-z0-9]+)?$/.test(platform)) {
    throw new TaskError("INVALID_PARAM", "platform is os/arch, such as linux/amd64");
  }
  // OpenVEX documents: a team's statements that a vulnerability does not affect them.
  const vexFiles = asList(input.vex).map((entry) => {
    const file = workspacePath(entry);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      throw new TaskError("INVALID_PARAM", `vex names '${file}', which is not a file on the workspace`);
    }
    return file;
  });
  const failOn = asChoice("failOn", input.failOn, ["none", ...SEVERITIES], "none");
  const failOnMalicious = asBoolean("failOnMalicious", input.failOnMalicious, false);
  const scanners = isSet(input.scanners) ? asList(input.scanners).map((s) => s.toLowerCase()) : SCANNERS;
  const unknown = scanners.filter((s) => !SCANNERS.includes(s));
  if (unknown.length) {
    throw new TaskError("INVALID_PARAM", `scanners names ${unknown.join(", ")}; the scanners are ${SCANNERS.join(", ")}`);
  }

  // A rerun shares the workspace with the attempt it replaces. Each file below is written only
  // when its scanner ran, so one left by that attempt would be read as this scan's. Start clean.
  // The exception is an SBOM the task was given that is itself one of those files: a rescan of
  // what the last scan wrote. It is what this scan reads, so it stays.
  const sbom = path.join(outDir, "sbom.cdx.json");
  fs.mkdirSync(outDir, { recursive: true });
  for (const name of ARTIFACTS) {
    const file = path.join(outDir, name);
    if (file !== givenSbom) fs.rmSync(file, { force: true });
  }

  let scanDir;
  const ran = [];
  const notRun = [];

  // ---- composition: one SBOM, which everything after it reads ----
  let source;
  let imageDigest = "";
  if (givenSbom) {
    if (!fs.existsSync(givenSbom) || !fs.statSync(givenSbom).isFile()) {
      throw new TaskError("NOTHING_TO_SCAN", `sbom names '${givenSbom}', which is not a file on the workspace`);
    }
    let given;
    try {
      given = JSON.parse(fs.readFileSync(givenSbom, "utf8"));
    } catch {
      throw new TaskError("NOTHING_TO_SCAN", "the SBOM is not valid JSON");
    }
    if (given?.spdxVersion) {
      // SPDX is converted, not read as it is: every count and the end-of-life check read
      // CycloneDX components, and an SPDX document has none. Left alone it would scan as an
      // SBOM with nothing in it, which looks clean.
      log.sys(`Converting the SPDX SBOM given (${givenSbom}) to CycloneDX`);
      const converted = path.join(outDir, "sbom.converting.json");
      const syft = await exec("syft", ["convert", givenSbom, "-o", `cyclonedx-json=${converted}`], { echo: false });
      if (syft.code !== 0 || !fs.existsSync(converted)) {
        fs.rmSync(converted, { force: true });
        throw new TaskError("SBOM_FAILED", `syft could not convert the SPDX SBOM: ${reasonFrom(syft.stderr)}`);
      }
      fs.renameSync(converted, sbom);
      ran.push("syft");
      source = "sbom-spdx";
    } else if (given?.bomFormat === "CycloneDX" || Array.isArray(given?.components)) {
      if (givenSbom !== sbom) fs.copyFileSync(givenSbom, sbom);
      log.sys(`Scanning the SBOM given (${givenSbom})`);
      source = "sbom-cyclonedx";
    } else {
      throw new TaskError("NOTHING_TO_SCAN", "sbom is neither a CycloneDX nor an SPDX JSON document");
    }
  } else if (image) {
    // The image is read from its registry, layer by layer, with no daemon and nothing run. A
    // credential is in a registry config only this run can read, as for copy-image.
    const auths = {};
    const secrets = [];
    if (isSet(input.username) || isSet(input.password)) {
      if (!isSet(input.username) || !isSet(input.password)) {
        throw new TaskError("MISSING_PARAM", "username and password are given together");
      }
      const auth = basicAuth(input.username, input.password);
      secrets.push(String(input.password), auth);
      auths[authKey(image)] = { auth };
    }
    const env = { ...process.env, DOCKER_CONFIG: writeDockerConfig(auths) };
    if (!asBoolean("tlsVerify", input.tlsVerify, true)) {
      // An unverified certificate, and plain HTTP too, but never plain HTTP with a credential:
      // a password is not sent unencrypted because TLS checking was turned off.
      env.SYFT_REGISTRY_INSECURE_SKIP_TLS_VERIFY = "true";
      if (secrets.length === 0) env.SYFT_REGISTRY_INSECURE_USE_HTTP = "true";
    }
    log.sys(`Building the SBOM of the image ${image}${platform ? ` (${platform})` : ""}`);
    const syft = await exec("syft", [`registry:${image}`, ...(platform ? ["--platform", platform] : []), "-o", `cyclonedx-json=${sbom}`], { echo: false, env, secrets });
    if (syft.code !== 0 || !fs.existsSync(sbom)) {
      throw new TaskError("SBOM_FAILED", `syft could not read the image: ${reasonFrom(syft.stderr)}`);
    }
    ran.push("syft");
    source = "image";
  } else {
    if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) {
      throw new TaskError("NOTHING_TO_SCAN", `there is no checkout at '${repo}'`);
    }
    scanDir = rootDirectory ? path.join(repo, rootDirectory) : repo;
    if (path.relative(repo, scanDir).startsWith("..") || !fs.existsSync(scanDir) || !fs.statSync(scanDir).isDirectory()) {
      throw new TaskError("NOTHING_TO_SCAN", `there is no directory '${rootDirectory}' in the checkout`);
    }
    log.sys(`Building the SBOM of ${scanDir}`);
    // --base-path keeps every location relative to the checkout root when the scan is scoped to a
    // subdirectory, so a path in the SBOM is a path in the repository.
    const syft = await exec("syft", [`dir:${scanDir}`, "--base-path", repo, "-o", `cyclonedx-json=${sbom}`], {
      echo: false,
    });
    if (syft.code !== 0 || !fs.existsSync(sbom)) {
      throw new TaskError("SBOM_FAILED", `syft could not build the SBOM: ${reasonFrom(syft.stderr)}`);
    }
    ran.push("syft");
    source = "directory";
  }

  let bom;
  try {
    bom = JSON.parse(fs.readFileSync(sbom, "utf8"));
  } catch {
    throw new TaskError("NOTHING_TO_SCAN", "the SBOM is not valid JSON");
  }
  if (source === "image") {
    // The digest syft reports for what it read, so the scan names its subject even when the
    // image was given by tag.
    const subject = String(bom?.metadata?.component?.version ?? "");
    imageDigest = /^sha256:[0-9a-f]{64}$/.test(subject) ? subject : "";
  }
  const digest = `sha256:${crypto.createHash("sha256").update(fs.readFileSync(sbom)).digest("hex")}`;
  // Packages, the operating system and the like: not the entries syft adds for the files it read
  // them from, which would make an SBOM look several times the size of what it describes.
  const components = Array.isArray(bom.components) ? bom.components.filter((c) => c?.type !== "file").length : 0;
  const written = ["sbom.cdx.json"];

  const results = {
    digest,
    components,
    source,
    imageDigest,
    vexSuppressed: "",
    vulnCritical: "",
    vulnHigh: "",
    vulnMedium: "",
    vulnLow: "",
    declaredOnly: "",
    unreadManifests: "",
    eolMatches: "",
    eolChecked: "",
    osvVulnerabilities: "",
    osvSkippedEcosystems: "",
    malicious: "",
    grypeDb: "",
    eolDb: "",
    osvDb: "",
  };
  // What the SBOM does not hold. Every scanner below reads only the SBOM, so what is missing
  // from it is missing from all of their findings.
  const declared = declaredOnly(bom);
  results.declaredOnly = declared.join(",");
  if (declared.length) {
    log.warn(`${declared.join(", ")} dependencies were read as declared, not resolved: what they bring in is not in the SBOM, so findings there are partial`);
  }
  if (scanDir) {
    const unread = unreadManifests(scanDir, repo);
    results.unreadManifests = unread.ecosystems.join(",");
    if (unread.files.length) {
      log.warn(`No lockfile for ${unread.files.slice(0, 10).join(", ")}${unread.files.length > 10 ? ` and ${unread.files.length - 10} more` : ""}: those dependencies are not in the SBOM and were not scanned`);
    }
  }

  // A reason is kept short: a task's results share a few kilobytes, and three long reasons at
  // once must not be what pushes a scan over it. The whole line is in the log.
  const skip = (tool, reason) => {
    notRun.push(`${tool}=${String(reason).slice(0, 120)}`);
    log.warn(`${tool} did not run: ${reason}`);
  };

  // ---- known vulnerabilities ----
  let counts;
  if (scanners.includes("grype")) {
    const out = await tool("grype", [`sbom:${sbom}`, "-o", "json", ...vexFiles.flatMap((file) => ["--vex", file])]);
    const report = out.ok ? parse(out.stdout) : undefined;
    if (report && Array.isArray(report.matches)) {
      counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
      for (const match of report.matches) {
        const severity = String(match?.vulnerability?.severity ?? "").toLowerCase();
        if (severity in counts) counts[severity] += 1;
      }
      Object.assign(results, { vulnCritical: counts.critical, vulnHigh: counts.high, vulnMedium: counts.medium, vulnLow: counts.low });
      if (vexFiles.length) {
        // A suppression is counted, so a finding a VEX statement removed is seen to have been
        // removed. The matches themselves are kept in vulnerabilities.json, under ignoredMatches.
        const suppressed = (Array.isArray(report.ignoredMatches) ? report.ignoredMatches : []).filter((match) =>
          (match.appliedIgnoreRules ?? []).some((rule) => rule.namespace === "vex"),
        );
        results.vexSuppressed = suppressed.length;
        log.sys(`${suppressed.length} vulnerability matches were suppressed by the VEX statements given${suppressed.length ? `: ${[...new Set(suppressed.map((m) => m.vulnerability?.id))].slice(0, 10).join(", ")}` : ""}`);
      }
      fs.writeFileSync(path.join(outDir, "vulnerabilities.json"), out.stdout);
      written.push("vulnerabilities.json");
      ran.push("grype");
      results.grypeDb = await grypeDb();
    } else {
      skip("grype", out.reason ?? "its report was not JSON");
    }
  }

  // ---- end of life ----
  if (scanners.includes("eol")) {
    const dataFile = process.env.EOL_DATA_FILE || "/opt/scan/eol/products.json";
    let data;
    try {
      data = loadEolData(dataFile);
    } catch (e) {
      skip("eol", `the end-of-life data could not be read: ${e.code ?? e.message}`);
    }
    if (data) {
      const packages = (Array.isArray(bom.components) ? bom.components : []).map((c) => ({
        name: c.name,
        version: c.version,
        type: c.type,
        purl: c.purl,
      }));
      // Base images from the checkout's Dockerfiles; an SBOM given to the task has no checkout to read.
      const images = scanDir ? baseImages(scanDir, repo, BASE_IMAGE_LIMIT) : [];
      if (images.length >= BASE_IMAGE_LIMIT) {
        log.warn(`Only the first ${BASE_IMAGE_LIMIT} base images found in Dockerfiles were checked for end of life`);
      }
      const { matches, recognised } = matchEol(data, [...packages, ...images]);
      results.eolMatches = matches.length;
      results.eolChecked = recognised;
      fs.writeFileSync(path.join(outDir, "eol.json"), JSON.stringify({ matches, source: { name: "endoflife.date", ...data.provenance } }));
      written.push("eol.json");
      ran.push("eol");
      results.eolDb = JSON.stringify(data.provenance);
    }
  }

  // ---- OSV advisories, malicious packages among them ----
  if (scanners.includes("osv")) {
    const osvFile = path.join(outDir, "osv.json");
    // 1 is "findings" and 128 is "no packages to scan": both are a scan that ran. 127 is a
    // database that could not be loaded with nothing found elsewhere, which is not run.
    const out = await tool(
      "osv-scanner",
      ["scan", "source", "-L", sbomForOsv(bom, sbom), "--offline-vulnerabilities", "--no-resolve", "--format", "json", "--output-file", osvFile],
      [0, 1, 128],
    );
    let report = out.ok && fs.existsSync(osvFile) ? parse(fs.readFileSync(osvFile, "utf8")) : undefined;
    if (out.ok && out.code === 128 && !report) {
      report = { results: [] };
      fs.writeFileSync(osvFile, JSON.stringify(report));
    }
    if (report && Array.isArray(report.results)) {
      const packages = report.results.flatMap((result) => result.packages ?? []);
      const malicious = packages
        .map((entry) => ({
          package: entry.package,
          vulnerabilities: (entry.vulnerabilities ?? []).filter((v) => String(v.id ?? "").startsWith("MAL-")),
        }))
        .filter((entry) => entry.vulnerabilities.length > 0);
      results.osvVulnerabilities = packages.reduce((sum, entry) => sum + (entry.vulnerabilities ?? []).length, 0);
      results.malicious = malicious.reduce((sum, entry) => sum + entry.vulnerabilities.length, 0);
      fs.writeFileSync(path.join(outDir, "malicious.json"), JSON.stringify(malicious));
      written.push("osv.json", "malicious.json");
      ran.push("osv");
      // osv-scanner carries on past an ecosystem it has no database for and reports what it found
      // in the others. Those packages were not checked, and the results say which.
      const skipped = [...new Set([...String(out.stderr ?? "").matchAll(/could not load db for (.+?) ecosystem/g)].map((m) => m[1]))];
      results.osvSkippedEcosystems = skipped.join(",");
      if (skipped.length) {
        log.warn(`osv has no database in this image for ${skipped.join(", ")}: packages from there were not checked`);
      }
      results.osvDb = osvDb();
    } else {
      fs.rmSync(osvFile, { force: true });
      skip("osv", out.reason ?? "its report was not JSON");
    }
  }

  await setResults({
    ...results,
    toolsRan: ran.join(","),
    toolsNotRun: notRun.join("; "),
    toolVersions: toolVersions(),
    artifactNames: JSON.stringify(written),
    outDir,
  });
  log.good(
    `${components} components; vulnerabilities c/h/m/l=${[results.vulnCritical, results.vulnHigh, results.vulnMedium, results.vulnLow]
      .map((n) => (n === "" ? "-" : n))
      .join("/")}; eol=${results.eolMatches === "" ? "-" : results.eolMatches}; malicious=${results.malicious === "" ? "-" : results.malicious}`,
  );

  if (failOn !== "none") {
    if (!counts) {
      throw new TaskError("SCAN_INCOMPLETE", `failOn is ${failOn}, but grype did not run, so the checkout cannot be passed`);
    }
    const failing = SEVERITIES.slice(0, SEVERITIES.indexOf(failOn) + 1).reduce((sum, s) => sum + counts[s], 0);
    if (failing > 0) {
      throw new TaskError("VULNERABILITIES_FOUND", `${failing} known vulnerabilities at ${failOn} severity or above`);
    }
  }
  if (failOnMalicious) {
    if (results.malicious === "") {
      throw new TaskError("SCAN_INCOMPLETE", "failOnMalicious is set, but osv did not run, so the checkout cannot be passed");
    }
    if (results.malicious > 0) {
      throw new TaskError("MALICIOUS_PACKAGES_FOUND", `${results.malicious} malicious-package advisories matched; see malicious.json`);
    }
  }
}

/**
 * The SBOM as osv-scanner can read it. syft writes the Go standard library's version the way Go
 * prints it ("go1.27.5"). Offline, osv-scanner cannot compare that with an advisory's range and
 * reports every advisory the standard library has ever had, some 170 of them. Given "1.27.5" it
 * matches correctly. So osv-scanner reads a copy with that version rewritten, in the version
 * field and in the package URL; the SBOM on the workspace, and what grype reads, is unchanged.
 */
function sbomForOsv(bom, sbom) {
  const isStdlib = (c) => c?.name === "stdlib" && /^pkg:golang\/stdlib(@|$)/.test(String(c.purl ?? ""));
  const plain = (c) => ({ ...c, version: String(c.version ?? "").replace(/^go(?=\d)/, ""), purl: String(c.purl).replace(/@v?go(?=\d)/, "@") });
  const needs = (c) => isStdlib(c) && (/^go\d/.test(String(c.version ?? "")) || /@v?go\d/.test(String(c.purl)));
  if (!Array.isArray(bom?.components) || !bom.components.some(needs)) return sbom;
  const copy = { ...bom, components: bom.components.map((c) => (needs(c) ? plain(c) : c)) };
  const dir = path.join(scratchDir(), "osv");
  fs.mkdirSync(dir, { recursive: true });
  // The file name is how osv-scanner knows it is a CycloneDX SBOM.
  const file = path.join(dir, "sbom.cdx.json");
  fs.writeFileSync(file, JSON.stringify(copy));
  return file;
}

/** Runs one scanner; { ok, code, stdout, reason }. A scanner that is missing is a reason, not a crash. */
async function tool(command, args, okCodes = [0]) {
  try {
    const out = await exec(command, args, { echo: false });
    if (okCodes.includes(out.code)) return { ok: true, code: out.code, stdout: out.stdout, stderr: out.stderr };
    return { ok: false, code: out.code, reason: reasonFrom(out.stderr) };
  } catch (e) {
    if (e.name === "TaskError") return { ok: false, reason: e.message };
    throw e;
  }
}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const provenance = (built, schema, checksum) =>
  built || schema || checksum ? JSON.stringify({ built: built || null, schema: schema || null, checksum: checksum || null }) : "";

/**
 * Which database each scanner had open, asked of the scanner at scan time: which build, which
 * schema, which checksum. It is what makes a finding traceable to the data that produced it.
 */
async function grypeDb() {
  const out = await tool("grype", ["db", "status", "-o", "json"]);
  const status = out.ok ? parse(out.stdout) : undefined;
  if (!status) return "";
  const checksum = /checksum=sha256(?:%3A|:)([0-9a-f]+)/i.exec(String(status.from ?? ""))?.[1];
  return provenance(status.built, String(status.schemaVersion ?? ""), checksum ? `sha256:${checksum}` : "");
}

/** osv-scanner has no status command; the image records what it downloaded beside the databases. */
function osvDb() {
  const dir = process.env.OSV_SCANNER_LOCAL_DB_CACHE_DIRECTORY;
  if (!dir) return "";
  const record = parse(readOr(path.join(dir, "provenance.json"), ""));
  return record ? provenance(record.built, record.schema, record.checksum) : "";
}

function toolVersions() {
  return readOr(process.env.SCAN_TOOL_VERSIONS_FILE || "/opt/boomerang/tool-versions", "").trim();
}

function readOr(file, fallback) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return fallback;
  }
}
