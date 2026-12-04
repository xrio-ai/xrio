# SPDX-License-Identifier: AGPL-3.0-only
# The xrio image with this repository and pnpm added, to run the repository's
# tests that need a browser in it, as its users run it: as the image's user,
# with its browser, its database and its settings, under seccomp.json. For
# checks alone; never published. Built from a copy of the repository without
# node_modules, as its context:
#
#   docker build --file infra/image/check/Dockerfile --build-arg IMAGE=<the image> <the copy>
ARG IMAGE
FROM ${IMAGE}

USER root
# pnpm's own build for Linux, which brings the Node.js it runs on, checked
# against a checksum pinned here: the image's Node.js has no npm to install it.
ARG PNPM_VERSION=11.22.0
ARG PNPM_SHA256=4c592fa410eb23b69691a9efb9bf21c87c15b3e9d88c6ec8acdd354a0eb8de71
ADD https://github.com/pnpm/pnpm/releases/download/v${PNPM_VERSION}/pnpm-linux-x64.tar.gz /tmp/pnpm.tar.gz
RUN set -eu; \
  echo "${PNPM_SHA256}  /tmp/pnpm.tar.gz" | sha256sum -c -; \
  mkdir /opt/pnpm; \
  tar -xzf /tmp/pnpm.tar.gz -C /opt/pnpm --no-same-owner; \
  ln -s /opt/pnpm/pnpm /usr/local/bin/pnpm; \
  rm /tmp/pnpm.tar.gz

COPY --chown=10001:10001 . /home/xrio/repository
USER 10001:10001
WORKDIR /home/xrio/repository
RUN pnpm install --frozen-lockfile
