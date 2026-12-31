# Catalogue definitions

One file per catalogue task that these images serve, in the shape of Flow's seed
(`service-core/src/main/resources/seed/tasks.json` and `task-revisions.json`): `task` is the
tasks.json head and `revisions[]` are the task-revisions.json documents, joined by `parentRef`.

These files are the source of truth for the param and result contract; Flow's seed is a copy of
them. Each task is of type `template`, and its revision pins `spec.image` to the exact tag it was
written against and names its command in `spec.command`.

| File | Command | Image |
| --- | --- | --- |
| `git-clone.json` | `git-clone` | `boomerangio/task-cicd` |
| `copy-image.json` | `copy-image` | `boomerangio/task-cicd` |
| `helm-upgrade.json` | `helm-upgrade` | `boomerangio/task-cicd` |
| `kubectl-apply.json` | `kubectl-apply` | `boomerangio/task-cicd` |
| `run-build.json` | `run-build` | `boomerangio/task-cicd-build` |
| `scan.json` | `scan` | `boomerangio/task-cicd-scan` |
| `build-image.json` | `build-image` | `boomerangio/task-cicd-image` |
| `maven-build.json`, `maven-test.json`, `gradle-build.json`, `gradle-test.json`, `node-build.json`, `node-test.json`, `python-build.json`, `python-test.json`, `go-build.json`, `go-test.json` | `run-build` | `boomerangio/task-cicd-build` |

The ten build and test files are presets: `run-build` with the script param's default filled in,
the way `ai-coding-agent` is a definition over the `agent` command. They are written by
[`presets/presets.mjs`](./presets/presets.mjs) from `run-build`'s newest revision and are not
edited by hand.

A revision is never edited once Flow has seeded it: a change to the contract is a new revision
pinned to the image tag that serves it. `tests/catalog.test.js` fails when a definition names a
param its command does not read, a result it does not set, or an image that is not a release of
this package.

| Revision | Image tag | What it adds |
| --- | --- | --- |
| 1 | `1.0.0` | The first contract of the six command tasks |
| 1 of `build-image` and of each preset | `1.1.0` | `build-image`, and the ten build and test presets. The six 1.0.0 tasks have no new revision |
