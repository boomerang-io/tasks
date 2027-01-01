import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import { test } from "node:test";
import { fileURLToPath } from "url";

// boomerangio/task-cicd-build and boomerangio/task-ai-coding are the same toolchain under two sets
// of commands: an agent that builds a checkout while it works, and the pipeline that builds it
// afterwards, should meet the same compilers. The toolchain is defined once, in images/toolchain,
// and these tests fail when either Dockerfile stops taking it from there.

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (file) => fs.readFileSync(path.join(REPO, file), "utf8");
const BUILD = "tasks/cicd/Dockerfile.build";
const CODING = "tasks/ai/Dockerfile.coding";
const INSTALL = "RUN --mount=type=bind,source=images/toolchain,target=/toolchain sh /toolchain/install.sh";

/** The runtime stage: everything from the last FROM on. */
const runtime = (file) => {
  const text = read(file);
  return text.slice(text.lastIndexOf("\nFROM "));
};
const between = (text, from, to) => text.slice(text.indexOf(from), text.indexOf(to) + to.length);

test("both toolchain images install the one shared toolchain, and nothing beside it", () => {
  for (const file of [BUILD, CODING]) {
    const stage = runtime(file);
    assert.ok(stage.includes(INSTALL), `${file} installs images/toolchain`);
    // A package, a user or a git setting added in one Dockerfile alone is the drift this guards.
    assert.doesNotMatch(stage, /\bapk\s+(add|upgrade|del)\b/, `${file} installs packages only through images/toolchain`);
    assert.doesNotMatch(stage, /\b(adduser|addgroup|useradd)\b/, `${file} creates the user only through images/toolchain`);
    assert.doesNotMatch(stage, /git config/, `${file} configures git only through images/toolchain`);
    assert.match(stage, /\nUSER 2000\n/, `${file} runs as 2000`);
  }
});

test("both toolchain images set the same environment and start from the same bases", () => {
  const env = (file) => between(runtime(file), "# >>> toolchain-env", "# <<< toolchain-env");
  assert.match(env(BUILD), /^# >>> toolchain-env[^\n]*\nENV JAVA_HOME=/);
  assert.equal(env(BUILD), env(CODING));
  // No ENV outside the shared block: one image must not gain a variable the other lacks.
  for (const file of [BUILD, CODING]) {
    assert.equal(runtime(file).match(/^ENV /gm).length, 1, `${file} sets its environment only in the toolchain-env block`);
  }
  const bases = (file) => [...read(file).matchAll(/^FROM (\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(bases(BUILD), bases(CODING));
});

test("the shared package list is what the README of each image says it has", () => {
  const packages = read("images/toolchain/packages.txt")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  assert.equal(new Set(packages).size, packages.length, "no package is listed twice");
  for (const expected of ["nodejs", "npm", "pnpm", "yarn", "maven", "gradle", "go", "git", "bash"]) {
    assert.ok(packages.includes(expected), `${expected} is in the toolchain`);
  }
  // A JRE beside the JDK replaces its module image, and javac then cannot start.
  assert.ok(packages.includes("openjdk-21-default-jdk") && !packages.some((name) => /default-jvm|-jre/.test(name)), "the JDK is installed without a JRE package beside it");
  // The versioned packages are named in both READMEs; a bump here must reach them.
  const jdk = packages.find((name) => /^openjdk-\d+$/.test(name)).replace("openjdk-", "");
  const python = packages.find((name) => /^python-\d/.test(name)).replace("python-", "");
  for (const file of ["tasks/cicd/README.md", "tasks/ai/README.md"]) {
    assert.match(read(file), new RegExp(`JDK ${jdk}\\b`), `${file} names JDK ${jdk}`);
    assert.match(read(file), new RegExp(`Python\\s+${python.replace(".", "\\.")}\\b`), `${file} names Python ${python}`);
  }
});
