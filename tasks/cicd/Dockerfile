# syntax=docker/dockerfile:1
#
# boomerangio/task-cicd - the CI/CD tasks that move code and releases: git-clone, copy-image,
# helm-upgrade and kubectl-apply. The uplift of the Boomerang CICD worker (boomerang-io/worker.cicd).
#
# Each catalogue revision (tasks/cicd/catalog) names this image by exact tag and one command. The
# same commands are built into two sibling images from the same tag: task-cicd-build
# (Dockerfile.build, the toolchains, for run-build) and task-cicd-scan (Dockerfile.scan, the
# scanners and their databases, for scan).
#
# Build context is the REPO ROOT so pnpm resolves @boomerang-io/task-core from the workspace.

# ---- deps: resolve this task's workspace dependencies with pnpm (as tasks/ai/Dockerfile does) ----
FROM alpine:3.24 AS deps

RUN apk add --no-cache bash coreutils nodejs npm

WORKDIR /workspace

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")

COPY packages/core ./packages/core
COPY tasks/cicd ./tasks/cicd

RUN pnpm install --prod --frozen-lockfile --filter @boomerang-io/task-cicd...
RUN pnpm --filter @boomerang-io/task-cicd deploy --prod /out

# ---- runtime ----
FROM cgr.dev/chainguard/wolfi-base:latest

# git with LFS and an ssh client for git-clone; crane for copy-image; helm and kubectl for the
# deploy tasks; nodejs runs the commands. `apk upgrade` first: the base tag can lag the repository.
RUN apk upgrade --no-cache \
    && apk add --no-cache nodejs bash coreutils ca-certificates-bundle \
        git git-lfs openssh-client crane helm kubectl

WORKDIR /opt/boomerang
COPY --from=deps /out ./

# The dispatcher sets the container command to a bare name, so each command is on PATH. wolfi-base
# ships no /usr/local/bin, hence /usr/bin; node resolves the link, so node_modules is still found.
RUN for c in git-clone run-build scan copy-image build-image helm-upgrade kubectl-apply; do \
      chmod +x /opt/boomerang/bin/$c.js && ln -s /opt/boomerang/bin/$c.js /usr/bin/$c; \
    done

# Non-root. 2000 is the numeric user the Flow service images and the other task images run as, so
# a checkout one task writes to the run workspace is one the next can read and change.
RUN addgroup -g 2000 flow \
    && adduser -D -u 2000 -G flow -h /home/flow flow
ENV HOME=/home/flow
USER 2000

# No ENTRYPOINT: the dispatcher sets the container command.
CMD ["git-clone"]
