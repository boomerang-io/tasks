#!/bin/sh
# Installs the shared toolchain into a wolfi-base image, as root, at build time. Run from a bind
# mount by tasks/cicd/Dockerfile.build and tasks/ai/Dockerfile.coding, so neither repeats it:
#
#   RUN --mount=type=bind,source=images/toolchain,target=/toolchain sh /toolchain/install.sh
#
# The ENV block that goes with it cannot live here (only a Dockerfile can set an image's
# environment); it is the block between the `toolchain-env` markers in both Dockerfiles, and
# tasks/cicd/tests/toolchain.test.js fails when the two differ.
set -eu

here=$(dirname "$0")

# `apk upgrade` first: the base tag can lag the package repository.
apk upgrade --no-cache
# shellcheck disable=SC2046
apk add --no-cache $(grep -v '^[[:space:]]*#' "$here/packages.txt" | grep -v '^[[:space:]]*$')

# The checkout on the run workspace may have been written by another task's user; a build that
# asks git about it (a version from `git describe`, a changed-files list) must not be refused.
git config --system --add safe.directory '*'

# Non-root. 2000 is the numeric user the Flow service images and the other task images run as, so
# a checkout one task writes to the run workspace is one the next can read and change. The home is
# where the toolchains' caches (~/.m2, ~/.gradle, ~/.npm, the Go cache) are written.
addgroup -g 2000 flow
adduser -D -u 2000 -G flow -h /home/flow flow
