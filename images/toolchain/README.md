# The shared build toolchain

One definition of the toolchain for the two images that build other people's code:

| Image | Dockerfile | Used by |
| --- | --- | --- |
| `boomerangio/task-cicd-build` | [`tasks/cicd/Dockerfile.build`](../../tasks/cicd/Dockerfile.build) | `run-build` and the per-language build and test tasks |
| `boomerangio/task-ai-coding` | [`tasks/ai/Dockerfile.coding`](../../tasks/ai/Dockerfile.coding) | `ai-coding-agent` |

They differ only in the commands on top. An agent that builds a checkout while it works and the
pipeline that builds it afterwards should meet the same compilers, so neither Dockerfile installs
a package of its own:

- [`packages.txt`](./packages.txt) is the package list;
- [`install.sh`](./install.sh) installs it, sets git's `safe.directory`, and creates the user
  (uid 2000, home `/home/flow`);
- the `ENV` block between the `toolchain-env` markers is the one thing each Dockerfile has to
  repeat, because only a Dockerfile can set an image's environment.

`tasks/cicd/tests/toolchain.test.js` fails when either Dockerfile installs something outside this
directory, when the two `ENV` blocks differ, or when the base images differ.

To add or change a tool: edit `packages.txt`, bump both packages' versions (`tasks/cicd` and
`tasks/ai`), and add a catalogue revision for each task whose image changed. The two images are
published from their own tags (`task-cicd@` and `task-ai@`), so each tag takes whatever this
directory holds at that commit: tag both from the same commit to publish the same toolchain.
