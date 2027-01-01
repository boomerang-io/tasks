# Catalogue definitions

One file per catalogue task that this image serves, in exactly the shape of Flow's seed
(`service-core/src/main/resources/seed/tasks.json` and `task-revisions.json`): `task` is the
tasks.json head and `revisions[]` are the task-revisions.json documents, joined by `parentRef`.

These files are the source of truth for the param and result contract; Flow's seed is a copy of
them. A contract change is one PR here (image, definition, README, fixtures together) and a seed
sync in Flow. `spec.image` pins the exact `boomerangio/task-ai:<version>` tag the revision was
written against and `spec.command` names the command in that image.

| File | Command | What it runs |
| --- | --- | --- |
| `ai-prompt.json` | `prompt` | one completion |
| `ai-agent.json` | `agent` | a tool-calling loop to a final answer |
| `ai-coding-agent.json` | `agent` | the same loop on the toolchain image `task-ai-coding`, for an agent that edits a checkout and runs its build |

Each file carries every revision of its task. A revision is never edited once Flow has seeded it:
a change to the contract is a new revision pinned to the image tag that serves it, and a workflow
pinned to an older revision keeps running against that revision's image.

| Revision | Image | What it adds |
| --- | --- | --- |
| 1 | `task-ai@2.0.0` | the family's first contract |
| 2 | `task-ai@2.1.0` | `images`, `imageDetail`, `maxImageBytes`; content parts in `messages` documented; OpenTelemetry spans when the executor configures an OTLP endpoint (environment only, no param) |
| 3 | `task-ai@2.2.0` | `ai-agent`: `workspaceTools`, `workdir`, `bashTimeoutSeconds`, `timeoutSeconds`; `output` fits `RESULTS_MAX_BYTES`. `ai-coding-agent` revision 1 is the same contract on `boomerangio/task-ai-coding:2.2.0` |
| `ai-coding-agent` 2 | `task-ai@2.3.0` | the same change as `ai-agent` revision 4; and `task-ai-coding` takes its toolchain from `images/toolchain`, shared with `task-cicd-build` (Python 3.13, and pnpm, yarn, jq, git-lfs, an ssh client and zip added). `ai-prompt` and `ai-agent` have no new revision; `task-ai:2.3.0` is the same commands as 2.2.0 |
| 4 | `task-ai@2.3.0` | `outputPath`; with `outputFile` set the reply is in the file only, a reply too large for a result fails the task rather than being cut, and the results are measured as they are encoded. `ai-prompt` revision 3 is the same change |

These two replace the original seeded `ai` task. `task-ai@2.0.0` is a major release because the
`prompt` command drops the 1.x contract rather than extending it: `endpoint` and `token` are
optional, `temperature` and `maxTokens` have no default and are sent only when set, and the
results carry three extra usage fields. A workflow node on the old `ai` task moves to `ai-prompt`;
the param names it already uses are unchanged.

## How Flow dispatches these

Flow's Kubernetes dispatcher runs an `ai` revision's declared `spec.image` and `spec.command` as
given (flow PR #558), but only when the image starts with an allowed prefix, by default
`boomerangio/task-ai`. A revision declaring any other image is refused at dispatch with the
never-started reason `ImageNotAllowed`; an operator who runs a different ai image adds its prefix
to `flow.dispatcher.ai.image-prefixes`. The original `ai` task, which relied on the
`flow.dispatcher.ai.image` fallback, is removed from the seed with this release.

When `endpoint` or `token` is left blank, the dispatcher's `flow.dispatcher.ai.endpoint` and
`flow.dispatcher.ai.token` reach the pod as `OPENAI_BASE_URL` and `OPENAI_API_KEY`, which the
image's SDK reads when no explicit value is given. An embedding product running these tasks
in-process supplies its own gateway settings instead.
