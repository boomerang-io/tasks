#!/usr/bin/env node
// Writes the per-language build and test definitions: catalogue tasks that are `run-build` with
// the script already filled in, so a workflow author picks "Maven Build" and does not write one.
// No command stands behind them but run-build, and no image but task-cicd-build.
//
//   node catalog/presets/presets.mjs        rewrites catalog/<name>.json for each preset below
//
// Each is run-build's newest revision with a display name, a description and the script's default.
// tests/catalog.test.js fails when a file here no longer matches what this would write.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const CATALOG = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
/** The task-cicd release these definitions were written against. A later one is a new revision. */
const VERSION = "1.1.0";
const DATE = { $date: "2027-01-01T00:00:00Z" };

const MVN = `# The project's own Maven wrapper when it has one, else the image's Maven.
if [ -x ./mvnw ]; then mvn=./mvnw; else mvn=mvn; fi`;
const GRADLE = `# The project's own Gradle wrapper when it has one, else the image's Gradle.
if [ -x ./gradlew ]; then gradle=./gradlew; else gradle=gradle; fi`;
const NODE_INSTALL = `# Install from the lockfile, with the package manager that wrote it.
if [ -f pnpm-lock.yaml ]; then pm=pnpm; pnpm install --frozen-lockfile
elif [ -f yarn.lock ]; then pm=yarn; yarn install --frozen-lockfile
elif [ -f package-lock.json ]; then pm=npm; npm ci
else pm=npm; npm install
fi`;
const VENV = `# A virtual environment in the checkout, so nothing is installed into the image's Python.
python3 -m venv .venv
. .venv/bin/activate
python -m pip install --quiet --upgrade pip
if [ -f requirements.txt ]; then pip install -r requirements.txt; fi`;

export const PRESETS = [
  {
    name: "maven-build",
    displayName: "Maven Build",
    icon: "Terminal",
    description: "Compile and package a Maven project without running its tests (mvn package -DskipTests), with the project's Maven wrapper when it has one.",
    script: `${MVN}
$mvn --batch-mode --no-transfer-progress -DskipTests package`,
  },
  {
    name: "maven-test",
    displayName: "Maven Test",
    icon: "Terminal",
    description: "Run a Maven project's tests and checks (mvn verify), with the project's Maven wrapper when it has one. Surefire's reports are left in target/surefire-reports.",
    script: `${MVN}
$mvn --batch-mode --no-transfer-progress verify`,
  },
  {
    name: "gradle-build",
    displayName: "Gradle Build",
    icon: "Terminal",
    description: "Compile and assemble a Gradle project without running its tests (gradle assemble), with the project's Gradle wrapper when it has one.",
    script: `${GRADLE}
$gradle --no-daemon --console=plain assemble`,
  },
  {
    name: "gradle-test",
    displayName: "Gradle Test",
    icon: "Terminal",
    description: "Run a Gradle project's tests and checks (gradle check), with the project's Gradle wrapper when it has one. Reports are left in build/reports.",
    script: `${GRADLE}
$gradle --no-daemon --console=plain check`,
  },
  {
    name: "node-build",
    displayName: "Node.js Build",
    icon: "Terminal",
    description: "Install a Node.js project's dependencies from its lockfile with the package manager that wrote it (pnpm, yarn 1 or npm) and run its build script, when it has one.",
    script: `${NODE_INSTALL}
$pm run --if-present build`,
    scriptYarn: true,
  },
  {
    name: "node-test",
    displayName: "Node.js Test",
    icon: "Terminal",
    description: "Install a Node.js project's dependencies from its lockfile with the package manager that wrote it (pnpm, yarn 1 or npm) and run its lint script, when it has one, and its test script.",
    script: `${NODE_INSTALL}
$pm run --if-present lint
$pm test`,
    scriptYarn: true,
  },
  {
    name: "python-build",
    displayName: "Python Build",
    icon: "Terminal",
    description: "Install a Python project's requirements into a virtual environment in the checkout and, when it has a pyproject.toml or setup.py, build its sdist and wheel into dist/.",
    script: `${VENV}
if [ -f pyproject.toml ] || [ -f setup.py ]; then
  pip install --quiet build
  python -m build
fi`,
  },
  {
    name: "python-test",
    displayName: "Python Test",
    icon: "Terminal",
    description: "Install a Python project's requirements (and requirements-dev.txt, and the project itself when it is installable) into a virtual environment in the checkout and run pytest.",
    script: `${VENV}
if [ -f requirements-dev.txt ]; then pip install -r requirements-dev.txt; fi
if [ -f pyproject.toml ] || [ -f setup.py ]; then pip install -e .; fi
python -m pytest --version >/dev/null 2>&1 || pip install --quiet pytest
python -m pytest`,
  },
  {
    name: "go-build",
    displayName: "Go Build",
    icon: "Terminal",
    description: "Compile every package of a Go module (go build ./...).",
    script: `go build ./...`,
  },
  {
    name: "go-test",
    displayName: "Go Test",
    icon: "Terminal",
    description: "Vet and test every package of a Go module (go vet ./... and go test ./...).",
    script: `go vet ./...
go test ./...`,
  },
];

/** yarn 1 has no --if-present: a missing script is an error there, so ask first. */
function forYarn(script) {
  return script.replace(/^\$pm run --if-present (\S+)$/gm, (_, name) => `if [ "$pm" = yarn ]; then if node -e 'process.exit(require("./package.json").scripts?.["${name}"] ? 0 : 1)'; then yarn run ${name}; fi; else $pm run --if-present ${name}; fi`);
}

/** The definition of one preset, from run-build's newest revision. */
export function definition(preset, runBuild) {
  const base = structuredClone(runBuild.revisions.at(-1));
  const script = preset.scriptYarn ? forYarn(preset.script) : preset.script;
  const params = base.spec.params.map((param) =>
    param.name === "script"
      ? { ...param, defaultValue: script, helpertext: "The commands to run. The default is this task's own; change it for a project that builds another way" }
      : param,
  );
  return {
    task: { ...structuredClone(runBuild.task), name: preset.name, creationDate: DATE },
    revisions: [
      {
        ...base,
        displayName: preset.displayName,
        description: `${preset.description} This is Run Build with the script filled in: every other setting, and every result, is Run Build's.`,
        icon: preset.icon,
        version: 1,
        changelog: { reason: "First revision", date: DATE },
        // Pinned to the image of the release that introduced the preset, not to run-build's.
        spec: { ...base.spec, image: `boomerangio/task-cicd-build:${VERSION}`, params },
        parentRef: preset.name,
      },
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const runBuild = JSON.parse(fs.readFileSync(path.join(CATALOG, "run-build.json"), "utf8"));
  for (const preset of PRESETS) {
    fs.writeFileSync(path.join(CATALOG, `${preset.name}.json`), JSON.stringify(definition(preset, runBuild), null, 2) + "\n");
    console.log(preset.name);
  }
}
