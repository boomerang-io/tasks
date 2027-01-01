// The build and test presets: catalogue tasks that are run-build with a script of their own, so a
// workflow author picks "Maven Build" and does not write one.
//
// The script is here, in the image, and not a default in the catalogue definition. A default is
// applied by the platform and each way a task reaches Flow treats it differently (the seed keeps
// it, an API import reads another key, the editor does not show it). A command that knows its own
// script behaves the same however the task was created, and the script a revision runs is the one
// in the image that revision pins.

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
const VENV = `# A virtual environment outside the checkout: nothing is installed into the image's Python, and
# nothing is left for a later scan or image build to pick up.
python3 -m venv "$HOME/.venv"
. "$HOME/.venv/bin/activate"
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
    description: "Install a Python project's requirements into a virtual environment and, when it has a pyproject.toml or setup.py, build its sdist and wheel into dist/.",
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
    description: "Install a Python project's requirements (and requirements-dev.txt, and the project itself when it is installable) into a virtual environment and run pytest.",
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

/** The script a preset runs, by name. */
export function presetScript(name) {
  const preset = PRESETS.find((entry) => entry.name === name);
  if (!preset) throw new Error(`no preset named '${name}'`);
  return preset.scriptYarn ? forYarn(preset.script) : preset.script;
}
