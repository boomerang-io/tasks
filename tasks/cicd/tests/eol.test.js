import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { baseImages, cycleOf, loadEolData, matchEol, purlKey } from "../lib/eol.js";
import { EOL_FIXTURE, eolDataFile } from "./eol-fixture.js";
import { tmpDir } from "./helpers.js";

test("a purl identifies a package whatever its version, qualifiers or encoding", () => {
  assert.equal(purlKey("pkg:npm/%40angular/core@9.1.0"), "pkg:npm/@angular/core");
  assert.equal(purlKey("pkg:npm/@angular/core@9.1.0?x=1#sub"), "pkg:npm/@angular/core");
  assert.equal(purlKey("pkg:maven/org.apache.logging.log4j/log4j-core@2.17.1?type=jar"), "pkg:maven/org.apache.logging.log4j/log4j-core");
});

test("a version belongs to the longest cycle that prefixes it", () => {
  const log4j = EOL_FIXTURE.result[1];
  assert.equal(cycleOf(log4j, "2.12.4").name, "2.12");
  assert.equal(cycleOf(log4j, "2.17.1").name, "2");
  assert.equal(cycleOf(log4j, "1.2.17").name, "1");
  assert.equal(cycleOf(log4j, "v2.20.0").name, "2");
  assert.equal(cycleOf(log4j, "3.0.0"), undefined);
  assert.equal(cycleOf(log4j, "21.0"), undefined);
  assert.equal(cycleOf(log4j, ""), undefined);
});

test("only components whose cycle has passed its date are matches", () => {
  const data = loadEolData(eolDataFile());
  const { matches, recognised } = matchEol(
    data,
    [
      { name: "log4j-core", version: "2.12.4", purl: "pkg:maven/org.apache.logging.log4j/log4j-core@2.12.4" },
      { name: "log4j-core", version: "2.17.1", purl: "pkg:maven/org.apache.logging.log4j/log4j-core@2.17.1" },
      { name: "@angular/core", version: "9.1.0", purl: "pkg:npm/%40angular/core@9.1.0" },
      { name: "@angular/core", version: "9.1.0", purl: "pkg:npm/%40angular/core@9.1.0" },
      { name: "future", version: "1.0.0", purl: "pkg:npm/future@1.0.0" },
      { name: "left-pad", version: "1.3.0", purl: "pkg:npm/left-pad@1.3.0" },
      { name: "no-purl", version: "1" },
    ],
    "2026-12-31",
  );
  assert.equal(recognised, 5);
  assert.deepEqual(
    matches.map((m) => [m.Cycle.ProductName, m.Cycle.ReleaseCycle, m.Cycle.Eol, m.Artifact.version]),
    [
      ["Apache Log4j", "2.12", "2021-12-14", "2.12.4"],
      ["Angular", "9", "2021-08-06", "9.1.0"],
    ],
  );
  assert.equal(matches[1].Cycle.LatestRelease, "9.1.13");
  // The date decides, not a flag frozen when the data was downloaded.
  assert.equal(matchEol(data, [{ name: "future", version: "1.0.0", purl: "pkg:npm/future@1.0.0" }], "2027-06-01").matches.length, 1);
  assert.match(data.provenance.checksum, /^sha256:[0-9a-f]{64}$/);
  assert.equal(data.provenance.built, "2026-12-31T08:23:06+00:00");
});

test("base images are read from Dockerfiles: stages, arguments and scratch are not images", () => {
  const repo = tmpDir();
  fs.mkdirSync(path.join(repo, "services", "api"), { recursive: true });
  fs.mkdirSync(path.join(repo, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "x", "Dockerfile"), "FROM node:16\n");
  fs.writeFileSync(
    path.join(repo, "Dockerfile"),
    ["ARG BASE=x", "FROM --platform=$BUILDPLATFORM node:16.20-alpine AS build", "FROM $BASE", "FROM build AS test", "FROM scratch", "FROM alpine:3.17.3", "FROM alpine:latest"].join("\n"),
  );
  fs.writeFileSync(path.join(repo, "services", "api", "Dockerfile.prod"), "from ghcr.io/acme/tool:2.1@sha256:abc\nFROM registry.example.com:5000/library/node:26\n");
  const images = baseImages(repo, repo);
  assert.deepEqual(images.map((i) => i.purl).sort(), ["pkg:docker/acme/tool@2.1", "pkg:docker/library/alpine@3.17.3", "pkg:docker/library/node@16.20", "pkg:docker/library/node@26"]);
  assert.equal(images.find((i) => i.version === "3.17.3").locations[0].path, "Dockerfile#L6");

  const { matches } = matchEol(loadEolData(eolDataFile()), images, "2026-12-31");
  assert.deepEqual(matches.map((m) => `${m.Cycle.ProductSlug} ${m.Cycle.ReleaseCycle}`).sort(), ["alpine-linux 3.17", "nodejs 16"]);
});
