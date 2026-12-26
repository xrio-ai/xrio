# SPDX-License-Identifier: AGPL-3.0-only
# A GitHub Actions runner for Xrio's checks, run on our build server while the
# repository is private. Based on GitHub's official runner image,
# pinned by digest; update the version, digest and checksums together, and
# UBUNTU_SNAPSHOT with them, and check that the new base image lists no apt
# source but Ubuntu's archive and the PPA removed below.
FROM ghcr.io/actions/actions-runner:2.339.1@sha256:c42d2486c3e48af611257202bf1616cceaa916d5b56d5a1c84a5a138d206e84f

ARG NODE_VERSION=26.15.1
ARG NODE_SHA256=382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae
ARG PNPM_VERSION=11.22.0
ARG SHELLCHECK_VERSION=0.12.0
ARG SHELLCHECK_SHA256=28827970d4166f58329182a0593f506ea54b40e34f18414ff43392baff9dc754
# The moment whose Ubuntu packages the image installs, from Ubuntu's snapshot
# service, which serves Ubuntu's archive as it was then. The archive itself
# keeps only the newest version of each package in each pocket, so a build
# without a layer cache would otherwise install whatever is newest that day,
# and fail once a pinned update is replaced. Moving it is how the image gets
# Ubuntu's updates, its unpinned packages included. After moving it, compare
# each pin below with what the new moment offers (apt-cache policy, after
# apt-get update): a replaced update no longer installs, but a pinned release
# version can still install while the moment offers its update, so nothing
# shows the pin is behind. Move a pin once what it was measured with reads the
# same with the new version, then run the checks on the new image before the
# runners get it. test-dockerfile.sh checks that the snapshot is set before
# the package steps.
ARG UBUNTU_SNAPSHOT=20261222T000000Z

USER root

# The build reads Ubuntu's archive alone. The base image also lists the Git PPA
# its Git came from, but Launchpad's snapshots of a PPA reach back only weeks,
# so a moment of it would stop resolving, and apt-get update would then fail.
# The image keeps the base image's Git, which its digest pins: the package
# step below leaves it, since the archive's is older. test-dockerfile.sh checks
# that this step runs before the package steps.
RUN rm /etc/apt/sources.list.d/git-core-ubuntu-ppa-noble.sources \
  && printf 'APT::Snapshot "%s";\n' "${UBUNTU_SNAPSHOT}" > /etc/apt/apt.conf.d/50xrio-snapshot

# Tools for the jobs (rsync, which the browser tools copy our C++ code with),
# then what Xrio Browser needs to run for the integration
# and parity tests: the libraries Chromium links against that the base image
# lacks, and one font family. The browser itself is mounted from the build
# server (stage-browser.sh). The ASan build and its native tests also link
# libpci, PangoCairo and libXtst, and binutils' addr2line symbolizes their
# sanitizer reports.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 rsync xz-utils \
    fontconfig fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
    libcairo2 libcups2t64 libgbm1 libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 \
    libxkbcommon0 libxrandr2 \
    libpci3 libpangocairo-1.0-0 libxtst6 binutils \
  && rm -rf /var/lib/apt/lists/*

# Speech Dispatcher with its eSpeak NG module, which the speech parity tests
# start with a PulseAudio server and a clocked silent sink of their own.
# Pinned to the versions those tests were measured with.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    libspeechd2=0.12.0~rc2-2build3 speech-dispatcher=0.12.0~rc2-2build3 \
    speech-dispatcher-audio-plugins=0.12.0~rc2-2build3 speech-dispatcher-espeak-ng=0.12.0~rc2-2build3 \
    libespeak-ng1=1.51+dfsg-12build1 pulseaudio=1:16.1+dfsg1-2ubuntu10.1 \
  && rm -rf /var/lib/apt/lists/*

# Node.js from the official release, checked against a checksum pinned here.
RUN set -eu; \
  cd /tmp; \
  archive="node-v${NODE_VERSION}-linux-x64.tar.xz"; \
  curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/${archive}"; \
  echo "${NODE_SHA256}  ${archive}" | sha256sum -c -; \
  tar -xJf "${archive}" -C /usr/local --strip-components=1 --no-same-owner; \
  rm -f "${archive}"; \
  npm install --global "pnpm@${PNPM_VERSION}"; \
  node --version; pnpm --version

# ShellCheck from the official release, checked against a checksum pinned here,
# so every job checks the shell scripts with the same version.
RUN set -eu; \
  cd /tmp; \
  archive="shellcheck-v${SHELLCHECK_VERSION}.linux.x86_64.tar.xz"; \
  curl -fsSLO "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/${archive}"; \
  echo "${SHELLCHECK_SHA256}  ${archive}" | sha256sum -c -; \
  tar -xJf "${archive}" --strip-components=1 --no-same-owner "shellcheck-v${SHELLCHECK_VERSION}/shellcheck"; \
  install -m 0755 shellcheck /usr/local/bin/shellcheck; \
  rm -f "${archive}" shellcheck; \
  shellcheck --version

# The parity harness's reference browser, from Google's storage, each checked
# against its pinned checksum. Xvfb gives its headful run a screen, and
# iproute2 sets up the network namespaces the harness and the leak tests run
# in (tests/reference/isolated.sh, tests/leaks/network.sh). Xvfb is pinned to
# the version the harness was measured with.
RUN apt-get update \
  && apt-get install -y --no-install-recommends xvfb=2:21.1.12-1ubuntu1.9 iproute2 unzip \
  && rm -rf /var/lib/apt/lists/*
# Chrome for Testing of Xrio Browser's Chromium version, or of the version
# packages/engine/tools/chrome-for-testing-references.txt gives in its place,
# the parity harness's reference (tests/reference/).
ARG REFERENCE_VERSION=159.0.8154.112
ARG REFERENCE_SHA256=6b10f4a9d82f26bff4c2ad4884f3ff955245de7cd8c9ec0745eee485fdd2f4eb
# The same for the version a pull request is moving Xrio Browser to, empty
# otherwise. One image serves every pull request: the one that moves needs this
# reference, and every other needs the current one until it merges. So a move
# sets these on main and deploys; its own pull request then puts them in
# REFERENCE_* and empties them, and deploying once it merges drops the old one.
# All four are declared here so that changing them rebuilds nothing before
# this step.
ARG NEXT_REFERENCE_VERSION=
ARG NEXT_REFERENCE_SHA256=
RUN set -eu; \
  cd /tmp; \
  install_reference() { \
    curl -fsSLo reference.zip \
      "https://storage.googleapis.com/chrome-for-testing-public/$1/linux64/chrome-linux64.zip"; \
    echo "$2  reference.zip" | sha256sum -c -; \
    mkdir -p "/opt/chrome-for-testing/$1"; \
    unzip -q reference.zip -d "/opt/chrome-for-testing/$1"; \
    rm -f reference.zip; \
    "/opt/chrome-for-testing/$1/chrome-linux64/chrome" --version; \
  }; \
  install_reference "${REFERENCE_VERSION}" "${REFERENCE_SHA256}"; \
  if [ -n "${NEXT_REFERENCE_VERSION}" ]; then \
    install_reference "${NEXT_REFERENCE_VERSION}" "${NEXT_REFERENCE_SHA256}"; \
  fi

# uv from the official release, checked against a checksum pinned here, and
# with it the Pythons the Python SDK is tested on: the oldest it supports and
# the newest. uv installs a Python from the list of downloads and checksums
# its own release carries, so PYTHON_VERSIONS names only versions that
# UV_VERSION's release lists: a newer Python can need a newer uv. Each is
# linked into /usr/local/bin as python<major>.<minor>, where the jobs' uv
# finds it, and UV_PYTHON_DOWNLOADS keeps the jobs' uv from downloading
# another. After the reference browser, so that moving these rebuilds nothing
# as large.
ARG UV_VERSION=0.13.17
ARG UV_SHA256=aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c
ARG PYTHON_VERSIONS="3.10.22 3.15.3"
RUN set -eu; \
  cd /tmp; \
  archive="uv-x86_64-unknown-linux-gnu.tar.gz"; \
  curl -fsSLO "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${archive}"; \
  echo "${UV_SHA256}  ${archive}" | sha256sum -c -; \
  tar -xzf "${archive}" --strip-components=1 --no-same-owner -C /usr/local/bin \
    uv-x86_64-unknown-linux-gnu/uv uv-x86_64-unknown-linux-gnu/uvx; \
  rm -f "${archive}"; \
  UV_PYTHON_INSTALL_DIR=/opt/uv/python UV_PYTHON_BIN_DIR=/usr/local/bin UV_CACHE_DIR=/tmp/uv-cache \
    uv python install ${PYTHON_VERSIONS}; \
  rm -rf /tmp/uv-cache; \
  uv --version; \
  for version in ${PYTHON_VERSIONS}; do "python${version%.*}" --version; done
ENV UV_PYTHON_DOWNLOADS=never
COPY entrypoint.sh /usr/local/bin/xrio-runner-start
COPY register.sh /usr/local/bin/xrio-runner-register
# Run by the runner before each job's steps; it refuses a fork's pull request
# whatever the job's workflow says (job-started.sh). The runner reads the
# setting from its own environment and runs a script by its extension.
COPY job-started.sh /usr/local/bin/xrio-runner-job-started.sh
ENV ACTIONS_RUNNER_HOOK_JOB_STARTED=/usr/local/bin/xrio-runner-job-started.sh

# The runner's registration is kept in /state, a volume owned by the runner user.
RUN chmod 0755 /usr/local/bin/xrio-runner-start /usr/local/bin/xrio-runner-register \
  /usr/local/bin/xrio-runner-job-started.sh \
  && mkdir -p /state && chown runner:runner /state

USER runner
ENTRYPOINT ["/usr/local/bin/xrio-runner-start"]
