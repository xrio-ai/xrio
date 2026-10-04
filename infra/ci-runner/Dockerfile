# SPDX-License-Identifier: AGPL-3.0-only
# A GitHub Actions runner for Xrio's checks, run on our build server while the
# repository is private. Based on GitHub's official runner image,
# pinned by digest; update the version, digest and checksums together.
FROM ghcr.io/actions/actions-runner:2.337.0@sha256:e5496277be5d09bc968b3d64911b74e219ac4a3f2edce956a3ecf9271bea1ef4

ARG NODE_VERSION=26.10.0
ARG NODE_SHA256=ca70e9e349de048b9522abb3adc05b3bd6f43c5ffd3ec57916c7da292f59f022
ARG PNPM_VERSION=11.22.0

USER root

# Tools for the jobs, then what Xrio Browser needs to run for the integration
# and stealth tests: the libraries Chromium links against that the base image
# lacks, and one font family. The browser itself is mounted from the build
# server (stage-browser.sh).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git libatomic1 xz-utils \
    fontconfig fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
    libcairo2 libcups2t64 libgbm1 libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 \
    libxkbcommon0 libxrandr2 \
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

COPY entrypoint.sh /usr/local/bin/xrio-runner-start
COPY register.sh /usr/local/bin/xrio-runner-register

# The runner's registration is kept in /state, a volume owned by the runner user.
RUN chmod 0755 /usr/local/bin/xrio-runner-start /usr/local/bin/xrio-runner-register \
  && mkdir -p /state && chown runner:runner /state

USER runner
ENTRYPOINT ["/usr/local/bin/xrio-runner-start"]
