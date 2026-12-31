# Boomerang CI/CD Tasks

The tasks a delivery workflow is built from: get the code, build it, know what is in it, promote
the image, deploy it. They are the uplift of the Boomerang CICD worker
([boomerang-io/worker.cicd](https://github.com/boomerang-io/worker.cicd)) onto the current task
contract, and each stands on its own: a workflow uses the ones it needs.

| Task | Command | Image | What it does |
| --- | --- | --- | --- |
| Git Clone | `git-clone` | `boomerangio/task-cicd` | One commit of a repository checked out on the run workspace, over HTTPS with a token or SSH with a key |
| Run Build | `run-build` | `boomerangio/task-cicd-build` | The repository's own build, test or package commands, on an image with the toolchains |
| Scan Dependencies | `scan` | `boomerangio/task-cicd-scan` | A CycloneDX SBOM, then known vulnerabilities, end-of-life components and malicious packages, offline |
| Build Container Image | `build-image` | `boomerangio/task-cicd-image` | An image built from a Dockerfile with BuildKit and pushed, with no Docker daemon and no privileged pod |
| Maven, Gradle, Node.js, Python and Go Build and Test | `maven-build`, `maven-test`, ... | `boomerangio/task-cicd-build` | Ten tasks that are Run Build with a script of their own: see [below](#build-and-test-tasks-per-language) |
| Copy Container Image | `copy-image` | `boomerangio/task-cicd` | An image copied between registries with crane |
| Helm Upgrade | `helm-upgrade` | `boomerangio/task-cicd` | A Helm release installed or upgraded |
| Kubectl Apply | `kubectl-apply` | `boomerangio/task-cicd` | Manifests applied to a cluster |

The param and result contract of each is its file in [`catalog/`](./catalog), which is what Flow
seeds; this page is about how they behave.

## How they fit together

```
git-clone ──► run-build ──► scan ──► build-image ──► copy-image ──► helm-upgrade | kubectl-apply
   │              │           │           │
   └── /workspace/repository ─┴───────────┴── /workspace/scan/*.json
```

The tasks share nothing but the run workspace. `git-clone` writes the checkout to `repository`
(any path param is absolute, or relative to `/workspace`), and `run-build`, `scan` and `build-image` read it from
there by default, so a workflow that keeps the defaults has nothing to wire but the URL. Every image
runs as user 2000, so what one task writes the next can change.

A revision's `spec.image` picks the image with the tools its command needs. They are built from one tag, `task-cicd@<version>`.

## The contract

- Params arrive as `PARAM_<NAME>` environment variables with the names in `PARAM_NAMES`; results
  go to `RESULTS_PATH`, one file per result or one JSON object, as `@boomerang-io/task-core` handles.
- A task fails with a reason at the start of its last line - `REF_NOT_FOUND - ...`,
  `SCRIPT_FAILED - ...` - that says what the workflow's author can change.
- No param value is ever logged. Credentials are never program arguments: they reach git through a
  credential helper, crane through a registry config, Helm on stdin and kubectl in a kubeconfig, each a
  file only that run can read and gone when it exits. What a program prints is masked for them.
- Programs are run without a shell, so a param is never parsed as one. The exception is the point
  of `run-build`: its `script` is a script.

## git-clone

```yaml
url: https://github.com/acme/app.git
ref: $(params.commit)          # a branch, a tag, a commit id, or blank for the default branch
token: $(params.githubToken)   # an installation token or a personal access token
```

- **Tokens are sent as Basic credentials**, `<username>:<token>`, with `x-access-token` as the
  username unless `username` says otherwise. GitHub's git endpoint answers a GitHub App
  installation token sent as `Authorization: Bearer` with "invalid credentials"; Basic is the form
  that works for installation tokens, personal access tokens and GitLab (`oauth2`) alike. A public
  repository is never sent the token at all: git offers credentials only when it is asked.
- **The token stays out of the checkout.** It is not in the remote URL or `.git/config`, so a later
  task that runs the repository's own code cannot read it, and it is offered only to the
  repository's host, so a submodule elsewhere does not receive it. A task that pushes later brings
  its own token.
- **The ref asked for is the ref checked out.** A branch is checked out as that branch, tracking
  `origin`; a tag or commit leaves HEAD detached and `branch` empty. A ref that does not exist fails
  with `REF_NOT_FOUND` rather than leaving some other commit in its place.
- **History is one commit deep** unless `depth` says otherwise (`0` is everything). A commit the
  server will not serve by id - or an abbreviated id, which no server looks up - is found by
  fetching the branches' full history.
- **A rerun** on the same workspace finds the last attempt's checkout: set `clean: true` and it is
  replaced; otherwise the task fails with `DESTINATION_NOT_EMPTY` rather than deleting something.
- `pullRequest: 42` also fetches `refs/pull/42/head` (GitHub's and Gitea's name for it; GitLab's
  is `refs/merge-requests/42/head`, which goes in `ref`). With no `ref` the pull request's head is
  what is checked out; with one, the head commit of a pull request from a fork can be that `ref`.
- **A token is not sent over `http://`** unless `allowHttpToken` is set, for a server with no TLS.
- **`clean` deletes only inside the workspace**: never the workspace root, which other tasks'
  files share, and never a directory elsewhere in the container.

A `file://` URL clones from a path in the container, such as a mirror on the workspace.

SSH: give `sshKey`, and `knownHosts` to pin the host's key; without it the key the host presents is
accepted. An HTTP proxy is taken from `HTTPS_PROXY`; SSH through a proxy is not supported.

## run-build

```yaml
script: |
  npm ci
  npm test
  npm run build
secretEnv: NPM_TOKEN=$(params.npmToken)
failOnError: false             # the workflow branches on the `succeeded` result instead
logFile: logs/build.log
```

The script runs under `bash -e` in `path` (default `repository`), with a time limit (default 1800
seconds) after which it and everything it started are stopped and `exitCode` is 124. It sees the
image's environment plus `env` and `secretEnv`, not the task's own params.

The image has Node with npm, pnpm and yarn; JDK 21 with Maven and Gradle; Python 3.13 with pip; Go;
git, make, gcc, curl and jq. The versions are the image's, so a tag of the image is a reproducible
toolchain; a project that needs another one extends the image (see `Dockerfile.build`) and points
its own revision at that.

That toolchain is defined once, in [`images/toolchain`](../../images/toolchain), and
`boomerangio/task-ai-coding` (the `ai-coding-agent` task) installs the same list, so the build an
agent runs while it works and the build the pipeline runs afterwards meet the same compilers.
`tests/toolchain.test.js` fails when the two Dockerfiles stop agreeing.

## Build and test tasks per language

`run-build` takes any script. For the common cases nobody should have to write one, so the
catalogue also has ten tasks that are `run-build` with a script of their own. Each is a command
of its own name in `task-cicd-build` (`maven-build` and so on) that runs `run-build`'s code with
the script the image holds for it. Every param and every result is `run-build`'s, except that
`script` is optional: blank runs the task's own script, which the log prints, and a value is run
in its place.

| Task | Name | What its script does |
| --- | --- | --- |
| Maven Build | `maven-build` | `mvn package -DskipTests`, with `./mvnw` when the project has one |
| Maven Test | `maven-test` | `mvn verify` |
| Gradle Build | `gradle-build` | `gradle assemble`, with `./gradlew` when the project has one |
| Gradle Test | `gradle-test` | `gradle check` |
| Node.js Build | `node-build` | installs from the lockfile with the package manager that wrote it (pnpm, yarn 1, npm), then the `build` script if there is one |
| Node.js Test | `node-test` | the same install, then the `lint` script if there is one, then `test` |
| Python Build | `python-build` | a virtual environment outside the checkout, `requirements.txt`, then `python -m build` when the project is installable |
| Python Test | `python-test` | the same environment, `requirements-dev.txt`, the project itself, then `pytest` |
| Go Build | `go-build` | `go build ./...` |
| Go Test | `go-test` | `go vet ./...` and `go test ./...` |

The scripts are in [`lib/presets.js`](./lib/presets.js), so the one a revision runs is the one in
the image it pins. They are not a default in the catalogue definition, because a default is the
platform's to apply and each way a task reaches Flow treats one differently: the seed keeps it, an
import over the API reads another key, and the editor shows an empty box, which then saves as an
empty value and overrides it. A command that knows its own script runs it in all three cases,
including a node saved with `script` empty. The definitions themselves are generated
(`node catalog/presets/presets.mjs`) from `run-build`'s newest revision, and the tests fail when
a file and the generator disagree. Each script has been run in the image against a small project
of its kind.

Two limits. A private package repository is the project's to configure: put the credential in
`secretEnv` and have the project's own `settings.xml`, `.npmrc` or `pip.conf` read it from the
environment. And the versions are the image's (JDK 21, Python 3.13, the current Node and Go): a
project that needs another extends the image.

## scan

```yaml
path: repository
rootDirectory: services/api    # optional: one component of a monorepo
failOn: high                   # optional: gate on severity
```

One syft pass builds the SBOM; each scanner then reads that SBOM and a database baked into the
image. Scanning a checkout or an SBOM touches no network; scanning an image reads it from its
registry and nothing else.

What is scanned is one of three things, and `source` says which:

```yaml
# a checkout (the default)
path: repository
```
```yaml
# the image that was pushed, by the digest build-image reported
image: registry.example.com/team/app@$(tasks.build.results.digest)
username: $(params.registryUser)
password: $(params.registryPassword)
```
```yaml
# an SBOM made elsewhere: CycloneDX or SPDX JSON
sbom: sbom/app-image.spdx.json
vex: repository/security/app.openvex.json
```

- **An image is scanned from the registry**, by syft, with no daemon and nothing run. Give it by
  digest and what is scanned is exactly what was pushed; `imageDigest` records it either way.
  `platform` picks one platform of a multi-platform image. The credential is in a registry config
  only this run can read. Dockerfile base images and missing lockfiles are things of a checkout,
  so `unreadManifests` is empty for an image. `tlsVerify: false` accepts an unverified
  certificate, and plain HTTP only when no password is given.
- **For an image's operating-system packages, grype is the one answering.** The OSV databases in
  the scan image are for language ecosystems (npm, PyPI, Maven, Go and the rest), so the OSV pass
  and the malicious-package check cover an image's language packages only, and
  `osvSkippedEcosystems` names the distribution (Alpine, Debian, ...) it did not read.
- **An SPDX SBOM is converted to CycloneDX** (`syft convert`) and that is what is scanned and kept
  as `sbom.cdx.json`. It is not read as it stands: the counts and the end-of-life check read
  CycloneDX components, and an SPDX document read that way has none, which would look clean. A
  document that is neither format is refused. The conversion keeps package URLs, which is what
  the scanners match on; it does not keep which file each package was found in, so `declaredOnly`
  is not assessed for an SPDX SBOM.
- **Checked against a real daily check.** Three image SBOMs in SPDX from a released product were
  scanned with that product's OpenVEX file and compared with its own grype and osv-scanner run of
  the day before. Every vulnerability match that run reported was found here; the handful extra
  were all from the database being a day newer. Every one of the 202 VEX statements suppressed
  its match, and the OSV counts were the same. One thing that comparison found is handled:
  offline, osv-scanner cannot compare the Go standard library's version as syft writes it
  (`go1.27.5`) and reports every advisory it has ever had, so it is given that version as
  `1.27.5`.
- **`vex` takes OpenVEX documents**: a team's statements that a vulnerability does not affect a
  product, or is fixed. grype leaves those matches out of the counts, `vexSuppressed` says how
  many, the log names them, and they stay in `vulnerabilities.json` under `ignoredMatches`, so a
  suppression is always visible. A statement matches by the package URL of the affected package
  as its product. VEX applies to grype's findings only: `osv.json` and `malicious.json` are not
  filtered, and a malicious-package match cannot be suppressed.

| File in `outDir` (default `scan`) | From | Result counts |
| --- | --- | --- |
| `sbom.cdx.json` | syft | `components` (packages and the like, not the file entries syft adds), `digest` |
| `vulnerabilities.json` | grype, as it reports | `vulnCritical`, `vulnHigh`, `vulnMedium`, `vulnLow` |
| `eol.json` | endoflife.date data | `eolMatches`, `eolChecked` |
| `osv.json` | osv-scanner, as it reports | `osvVulnerabilities` |
| `malicious.json` | `osv.json` cut to `MAL-` advisories | `malicious` |

- **Not run is not clean.** A scanner that fails - a database it cannot load, an SBOM it cannot
  read - writes no file, leaves its counts empty and is named in `toolsNotRun` with the reason. The
  task still succeeds, because the other scanners' findings are real; it fails only when there is
  nothing to scan, or when `failOn` is set and grype could not answer.
- **The SBOM is built from files, not from a build**, and the results say where that leaves a
  gap. A lockfile gives the whole dependency tree. A `pom.xml` or a `requirements.txt` gives only
  what is declared, so the dependencies those bring in are missing: `declaredOnly` names the
  ecosystems (`maven`, `pypi`). A `package.json` or `build.gradle` with no lockfile beside or
  above it gives nothing at all: `unreadManifests` names those (`npm`, `gradle`). With either set,
  finding nothing in that ecosystem is not the same as it being clean. Committing the lockfile
  closes the gap; the task does not run a build to resolve dependencies.
- **`failOn` is about grype's severities only.** A malicious package or an OSV-only advisory does
  not trip it; `failOnMalicious: true` fails the task on any `MAL-` match, and when osv could not
  run to say.
- **An ecosystem osv has no database for is named.** osv-scanner carries on past it and reports
  what it found in the others, so `osvSkippedEcosystems` lists what was not checked (CRAN, say, or
  an operating system's packages when an image's SBOM is given). When nothing else was found
  either, osv-scanner gives up and the whole of osv is not run.
- **Every finding is traceable to its data.** `grypeDb`, `eolDb` and `osvDb` are each
  `{built, schema, checksum}` for the database that was read. The databases are as old as the
  image: a newer database is a newer image.
- **End of life** is matched against [endoflife.date](https://endoflife.date)'s published data: a
  component is tied to a product by the package identifiers that data carries, to a release cycle
  by its version, and reported when that cycle's end-of-life date has passed. Base images named by
  `FROM` lines in the checkout's Dockerfiles (up to 20 of them, three directories deep) are checked
  too. `eol.json` keeps the shape of xeol's
  report - `{matches: [{Cycle, Artifact}]}` - which this replaces: xeol's database host has been
  gone since November 2026 (xeol-io/xeol#607). A runtime named in no lockfile and no Dockerfile (a
  Node version in `.nvmrc`, say) is not seen.
- **Malicious packages** are OSV's `MAL-` advisories. OSV databases are baked for npm, PyPI, Maven,
  Go, RubyGems, NuGet, crates.io, Packagist, Pub, Hex and GitHub Actions.

`sbom: path/to/sbom.cdx.json` scans an SBOM made earlier instead of the checkout, for a rescan
against a newer image's databases.

## build-image

```yaml
image: registry.example.com/team/app:$(params.version)
additionalTags: latest
username: $(params.registryUser)
password: $(params.registryPassword)
platforms: linux/amd64, linux/arm64      # optional: one multi-platform image
buildArgs: |
  VERSION=$(params.version)
buildSecrets: |                          # RUN --mount=type=secret,id=NPM_TOKEN ...
  NPM_TOKEN=$(params.npmToken)
cache: registry.example.com/team/app:cache
```

Builds the Dockerfile in `path` (default `repository`) with [BuildKit](https://github.com/moby/buildkit)
and pushes it. `digest` is what was pushed and `image` is that as `repository@sha256:...`, which is
what `copy-image` and a deploy should be given. Every tag is the one manifest.

- **Credentials are never arguments.** `username` and `password` are for the registry of `image`;
  `registryCredentials` takes a line per further registry (`registry username password`) for a
  private base image or a cache elsewhere. They go in a registry config only this run can read.
- **A secret the build needs is a build secret, not a build argument.** A build argument is
  recorded in the image's history. A `buildSecrets` entry is mounted for the one `RUN` that asks
  for it and is in no layer.
- **Multi-platform is supported in one build**: `platforms` lists them, and a `RUN` for another
  architecture runs under the emulators in the image, with nothing to set up on the node. It is
  slow for a heavy build; a Dockerfile that cross-compiles avoids the emulation.
- **`push: false`** builds and discards: a check that the Dockerfile builds, on a pull request.
- **`tlsVerify: false`** reaches the push and the cache only. A base image on a registry with no
  TLS or a self-signed certificate is not covered: the in-pod daemon has no setting for it here.
- **`sbom: true` and `provenance: min` or `max`** have BuildKit attach an SBOM of what it built
  and a statement of how it was built to the image it pushes; `attestations` says what was
  attached, and the pushed digest is then that of an index holding the image and its
  attestations. The SBOM is written by a scanner image the builder pulls at build time,
  `docker/buildkit-syft-scanner` from Docker Hub: a cluster that cannot reach Docker Hub mirrors
  it and names the mirror in `sbomGenerator`, or the build fails at that step. That image is run
  over everything the build produced, so name it by digest (`name@sha256:...`) where you can; the
  default is a tag. `max` provenance
  records build arguments, which is one more reason a secret is never one. These are unsigned:
  they say what the builder saw, and anyone who can push to the repository can replace them.
- **`cache`** reads and writes the layer cache at a registry reference. Without it every build
  starts cold, since the builder's disk is the pod's and goes with it.

### What it needs from the cluster

The worker used kaniko and `img`. Neither is carried over: `img` is unmaintained; kaniko's upstream
was archived in 2025, the forks that continue it do not build an ordinary Dockerfile unless they
run as root, and it must run in its own image. BuildKit is the maintained builder. The normal mode is in the
task's pod: a rootless BuildKit daemon started for the one build, with nothing else to deploy.
`buildkitHost` is an option for an operator who already runs a BuildKit daemon of their own. The
build is the same either way.

| | In the task's pod (the normal mode, blank `buildkitHost`) | Optional: a daemon the operator runs (`buildkitHost` set) |
| --- | --- | --- |
| What runs in the pod | a rootless BuildKit daemon for the one build, as user 2000 | only the client |
| Privileged pod | no | no (for the task; the daemon is the operator's to secure) |
| User | 2000; the daemon is root only inside its own user namespace | 2000 |
| seccomp | must allow `unshare` and `mount`: `Unconfined`, or a profile that permits them. The container runtime's default profile (`RuntimeDefault`) does not | any |
| AppArmor | on nodes that have it, must not deny `mount`: the runtime's default profile does | any |
| `allowPrivilegeEscalation` | must not be `false` (`newuidmap` and `newgidmap` carry a file capability) | any, `false` included |
| Capabilities | `SETUID` and `SETGID` in the bounding set, which is the runtime's default | none: runs with all dropped |
| Pod Security level | below `baseline` where seccomp or AppArmor has to be set `Unconfined` explicitly | `restricted` is enough |
| Disk | layers on the pod's own disk: its ephemeral-storage limit bounds the build | the daemon's |

The in-pod mode needs the left column from whatever runs the pod: in short, seccomp off for this
task's container, or a profile that permits `unshare` and `mount`. The task cannot ask for that
itself; it is for the installation to give this task's pod. Where the pod does not have it, the
task fails at once with `BUILDER_UNAVAILABLE` and says which of these was refused.

An operator who runs their own BuildKit daemon can point the task at it with `buildkitHost`, and
the pod then needs nothing. Have that daemon require a client certificate and give the task
`caCertificate`, `clientCertificate` and `clientKey`; a daemon that accepts builds from anyone on
the network runs anyone's Dockerfile, and the task warns when it connects without them.

### What a Dockerfile can reach

A Dockerfile is code, and a pull request's Dockerfile, or a base image's `ONBUILD`, is someone
else's code running next to push credentials. In the pod, build steps share the pod's process
namespace (Kubernetes cannot give them their own), so this was tested with a Dockerfile written
to steal them:

- it **can** list the pod's processes and read their command lines, which is why no credential
  or secret is ever an argument, to the client or to the daemon;
- it **can** signal those processes, so a hostile Dockerfile can stop its own build;
- it **cannot** read their environment (`/proc/<pid>/environ`) or their files
  (`/proc/<pid>/root`): the kernel refuses, because the task and the daemon are outside the
  build's user namespace. The registry config and the secret files are also mode 600 in a
  directory only the task's user can enter, and the builder's processes are started without the
  task's `PARAM_` variables.

That is one kernel boundary, tested in a container and not on every runtime. Where the cluster
has a sandboxed (VM) runtime, running this task's pod in it puts a second boundary around the
build.

What has been run for real, in containers and not on a cluster: as user 2000 and unprivileged,
with seccomp off the in-pod builder builds, pushes (anonymous and with a password), tags, caches
and builds two platforms; with the runtime's default seccomp profile, or with privilege escalation
off, it is refused as described; and with `buildkitHost` it builds from a container with the
default profile, privilege escalation off and every capability dropped. Not tried: AppArmor, a
real Kubernetes pod, and a daemon that requires a client certificate (the certificate params are
covered by the unit tests only).

## Build, then know what was pushed

```
build-image (sbom, provenance) ──► scan (image: repo@digest) ──► copy-image ──► deploy
```

`build-image` reports the digest it pushed, and `scan` given `image: repository@digest` reads
that same image back from the registry, so the SBOM and every finding are of what will run, not
of the checkout it was built from. Add `failOnMalicious: true` to stop a release on a malicious
package, and `vex` for what the team has assessed. Scanning the checkout as well, before the
build, catches a malicious dependency before its install scripts run in a build step.

Two things this does not do yet. Nothing is signed: there is no task to sign an image, attach a
signed SBOM attestation, or verify one, because a task pod has no identity to sign with and how
it should get one is a decision for the installation. And the scan answers from the databases
baked into its image, so a daily re-scan of a released image finds new advisories only as often
as that image is rebuilt.

## copy-image, helm-upgrade, kubectl-apply

```yaml
# copy-image
source: build.example.com/team/app:1.2.3-rc.4
destination: registry.example.com/prod/app:1.2.3
additionalTags: 1.2, latest
```

```yaml
# helm-upgrade
release: api
chart: acme/api                       # or oci://ghcr.io/acme/charts/api, or a chart on the workspace
repoUrl: https://charts.example.com
namespace: prod
reuseValues: true
set: image.tag=$(params.version)
rollbackOnFailure: true
```

```yaml
# kubectl-apply
files: repository/k8s
namespace: prod
waitFor: deployment/api
```

`copy-image` resolves the source to its digest and copies by that digest, so what lands is what
was resolved and `digest` is what was copied. Source and destination on the same registry share
one set of credentials: a pull-only and a push-only account for one host cannot both be given.

`helm-upgrade` passes each `set` line as `--set`, so Helm reads a comma or a brace in a value as a
list: escape it (`a\,b`) or put the value in `values`.

The two deploy tasks take the cluster the same way: `kubeconfig` as text, or `server` and `token`
(https only, with `caCertificate`), or neither to act as the task pod's own service account.

## What came from the CICD worker, and what did not

| worker.cicd | Here | What changed |
| --- | --- | --- |
| `git clone` (`git-clone.sh`) | `git-clone` | SSH only before; HTTPS tokens now. Submodules and LFS are opt-in. The key is a private file, and the host key can be pinned |
| `build java/node/python`, `jar`, `npm`, `wheel` and `test` (the `compile-*.sh`, `unit-*.sh`, `static-*.sh` scripts) | `run-build` | The scripts wrapped `mvn`, `gradle`, `npm` and `pip`; the command is now the repository's to give. Toolchains are in the image rather than installed by nvm and curl at run time |
| `deploy containerRegistry` (`containerregistry.sh`) | `copy-image` | crane in place of skopeo (Wolfi's skopeo package carries critical findings; its crane does not). Whole image references; credentials in a private registry config, not arguments; TLS verified by default; every platform copied, digest unchanged |
| `deploy helm`, `helmUpgrade` (`helm.sh`, `helm-upgrade.sh`) | `helm-upgrade` | Helm 3 and 4. Values files, `--set`, reuse-values, the wait for a pending release and rollback are kept; detecting the chart or release by listing the namespace is not |
| `deploy kubernetes` (`kubernetes.sh`) | `kubectl-apply` | One apply for all files; manifests are no longer printed (they include Secrets); rollouts can be waited for |
| `build container` (`package-container.sh` with img, `package-container-kaniko.sh`) | `build-image` | BuildKit in place of img and kaniko, rootless and unprivileged. The registry password is in a private config (the kaniko script printed it); build secrets are not build arguments; several platforms in one build; the digest is a result |
| - | `scan` | New: the worker's WhiteSource step needed that product; this needs nothing but the image |
| `compile-java.sh`, `compile-node.sh`, `compile-python.sh`, `unit-java.sh`, `unit-node.sh` | `maven-build`, `maven-test`, `gradle-build`, `gradle-test`, `node-build`, `node-test`, `python-build`, `python-test`, `go-build`, `go-test` | `run-build` under ten more command names, each with its own script in the image. Gradle and Go are new (the worker's Gradle branches exited 1). The language version is the image's, not a param that picked among installed JDKs or ran nvm |
| `static-java.sh`, `static-node.sh`, `static-python.sh`, `static-docker.sh`, `sonarqube.sh` | not carried over | All five were one thing: a SonarQube analysis against a server the operator runs, with the scanner downloaded at run time. `scan` does not replace it (it reads dependencies, not source). A Maven or Gradle project can run its Sonar plugin from `run-build` today |
| `lint-helm.sh`, `package-helm.sh` | not carried over yet | `helm lint` and chart packaging; Helm is in `task-cicd`, so these are a small command there when wanted |
| `selenium-*.sh`, `whitesource.sh` | not carried over | Needed a Sauce Labs account and a WhiteSource licence |

Not here yet: packaging and publishing Helm charts, copying cosign signatures with an
image, and the worker's SonarQube, WhiteSource and Selenium steps, which a `run-build` script can
run against a team's own server.

## Rebuilding

The base images are Wolfi's `latest` and its packages are not pinned, as for this repository's
other task images: a rebuild picks up fixed packages, so two builds of one version are not
byte-identical. `toolVersions` and the `*Db` results record what a given image actually ran with.

## Developing

```bash
pnpm install          # at the repository root
cd tasks/cicd
npm test              # node --test: every command driven through its environment
```

The tests need `git` (they clone from local repositories, and from a local server that accepts only
Basic credentials) and no network. The other tools - crane, helm, kubectl, the scanners - are
stood in for by scripts that record how they were called.

To build an image, from the repository root:

```bash
docker build -f tasks/cicd/Dockerfile       -t boomerangio/task-cicd:dev .
docker build -f tasks/cicd/Dockerfile.build -t boomerangio/task-cicd-build:dev .
docker build -f tasks/cicd/Dockerfile.scan  -t boomerangio/task-cicd-scan:dev .   # downloads ~5 GB of databases
```
