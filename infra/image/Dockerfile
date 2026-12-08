# SPDX-License-Identifier: AGPL-3.0-only
# The xrio image, for linux/amd64: `xrio serve`, the Engine with its listener,
# with Xrio Browser and the location database. build.sh makes its context, the
# packed xrio package, the browser's archive and the database, and gives each
# file's SHA-256, which the steps below check before they use it, so that the
# image holds the files a release names and no others.
#
# The browser runs with its sandbox on, which needs user namespaces: the
# container runs under seccomp.json, beside this file, which allows them.
# Without it, Docker's default profile refuses them, and the browser does not
# start: the image never turns the sandbox off. Where the host's AppArmor
# makes Docker's own AppArmor profile refuse them too, the container also runs
# under xrio-image.apparmor, beside this file, which the host's administrator
# loads.

# Ubuntu 24.04, the release CI's runner image runs the browser's tests on,
# pinned by digest. Move it with UBUNTU_SNAPSHOT.
ARG BASE=ubuntu:24.04@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391

FROM ${BASE} AS base
# The moment whose Ubuntu packages the image installs, from Ubuntu's snapshot
# service, which serves Ubuntu's archive as it was then, so that a build
# without a layer cache installs the same versions. Moving it is how the image
# gets Ubuntu's updates.
ARG UBUNTU_SNAPSHOT=20261203T000000Z
# The pinned base's source versions can predate the installation snapshot.
ARG UBUNTU_BASE_SOURCE_SNAPSHOT=20261123T000000Z
ARG UBUNTU_ARCHIVE_KEYRING_SHA256=80a36b0a6de2f69f49d2df75ef473ccde121e9e190b9ea01d20a4f63778d5c31
# The snapshot service is reached over https, and the base image has no
# certificates to check its server by: so the first fetch, which installs
# them, goes without that check. apt checks every file it fetches against
# Ubuntu's signed index whatever the transport, as it does over the plain
# http sources the base image names, so a server that is not Ubuntu's can
# withhold packages, or offer an older index Ubuntu signed, but cannot change
# a package. Every later fetch checks the server, and so the snapshot it
# serves. Then Node.js's one library the base image lacks, libatomic.
RUN printf 'APT::Snapshot "%s";\n' "${UBUNTU_SNAPSHOT}" > /etc/apt/apt.conf.d/50xrio-snapshot \
  && apt-get -o Acquire::https::Verify-Peer=false update \
  && apt-get -o Acquire::https::Verify-Peer=false install -y --no-install-recommends ca-certificates \
  && apt-get update \
  && apt-get install -y --no-install-recommends libatomic1 \
  && rm -rf /var/lib/apt/lists/*

# Node.js and the xrio package. The package declares no dependencies and no
# install script, so npm installs its files alone; only Node itself is copied
# into the image, with its LICENSE and without npm, which nothing there runs.
# NODE_LICENSE_SHA256 is that LICENSE's, from the download NODE_SHA256 pins,
# so that check-image.sh can tell the image holds that file.
FROM base AS node
ARG NODE_VERSION=26.13.1
ARG NODE_SHA256=518674de2b621728a5e4486f5fb3b7d2900bb3cc4aa97969edaa463db99f9778
ARG NODE_SOURCE_SHA256=a7f6204ff63b6a2cd274d48903285abb86ed53a99070e532d4c2fd787457d9e6
ARG NODE_BINARY_SHA256=d931c649850ffa7155b8ceffb400dc916ef325866e509cc52ae36e33e8fbb9a9
ARG NODE_LICENSE_SHA256=8e603aa87c70d36e497004f0dec63111511cb61b7d65ace12e10ea791599286c
ARG XRIO_PACKAGE_SHA256
ADD https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz /tmp/node.tar.gz
COPY xrio.tgz /tmp/xrio.tgz
ENV PATH=/opt/node/bin:${PATH}
RUN set -eu; \
  echo "${NODE_SHA256}  /tmp/node.tar.gz" | sha256sum -c -; \
  echo "${XRIO_PACKAGE_SHA256}  /tmp/xrio.tgz" | sha256sum -c -; \
  mkdir /opt/node; \
  tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1 --no-same-owner; \
  echo "${NODE_BINARY_SHA256}  /opt/node/bin/node" | sha256sum -c -; \
  echo "${NODE_LICENSE_SHA256}  /opt/node/LICENSE" | sha256sum -c -; \
  npm install --global --prefix /opt/xrio --ignore-scripts --no-audit --no-fund /tmp/xrio.tgz; \
  package=/opt/xrio/lib/node_modules/xrio-dev; \
  install -d /licenses/xrio; \
  install -m 0644 "$package/LICENSE" "$package/NOTICE" "$package/THIRD_PARTY_NOTICES.txt" /licenses/xrio/; \
  if [ -d "$package/cmaps" ]; then install -D -m 0644 "$package/cmaps/LICENSE" /licenses/xrio/cmaps/LICENSE; fi; \
  /opt/xrio/bin/xrio --version

# The browser, from the archive xrio browser update installs, and the location
# database.
FROM base AS browser
ARG BROWSER_ARCHIVE_SHA256
ARG LOCATION_DATABASE_SHA256
COPY browser.tar.xz location-database.mmdb /tmp/
RUN set -eu; \
  echo "${BROWSER_ARCHIVE_SHA256}  /tmp/browser.tar.xz" | sha256sum -c -; \
  echo "${LOCATION_DATABASE_SHA256}  /tmp/location-database.mmdb" | sha256sum -c -; \
  apt-get update; \
  apt-get install -y --no-install-recommends xz-utils; \
  mkdir -p /opt/xrio/browser; \
  tar -xJf /tmp/browser.tar.xz -C /opt/xrio/browser --no-same-owner; \
  install -m 0644 /tmp/location-database.mmdb /opt/xrio/dbip-city-lite.mmdb

FROM base
# The libraries the browser links against that the base image lacks; Xvfb,
# which gives a headed Session its screen; and tini, the container's first
# process, which passes signals on and reaps the processes a browser leaves
# to it, as its crash handler, which it starts detached. prlimit, from
# util-linux, with which start.sh and the Engine lower the core size limit,
# and tar are in the base image.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 \
    libexpat1 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    xvfb tini \
  && rm -rf /var/lib/apt/lists/*

COPY --from=node /opt/node/bin/node /usr/local/bin/node
# Node.js's license, which also gives the licenses of the code Node.js builds
# into its executable, as OpenSSL, ICU and V8.
COPY --from=node /opt/node/LICENSE /licenses/node/LICENSE
COPY --from=node /opt/xrio /opt/xrio
COPY --from=browser /opt/xrio/browser /opt/xrio/browser
COPY --from=browser /opt/xrio/dbip-city-lite.mmdb /opt/xrio/dbip-city-lite.mmdb
COPY --from=browser /opt/xrio/browser/LICENSE /opt/xrio/browser/NOTICE /opt/xrio/browser/THIRD_PARTY_NOTICES.html /opt/xrio/browser/xrio-browser.spdx.json /licenses/xrio-browser/
COPY --from=node /licenses/xrio/ /licenses/xrio/
# The location database's credit, which its license asks to go wherever it
# does, from the package that carries it.
COPY --from=node /opt/xrio/lib/node_modules/xrio-dev/LOCATION_DATABASE_NOTICE.txt /licenses/LOCATION_DATABASE_NOTICE.txt
# Executable in the build context, whose modes COPY keeps.
COPY start.sh /usr/local/bin/xrio-start

# A user of its own, which owns its home, where the Engine keeps its state, and
# nothing else: the browser and the database are root's, and it only reads
# them. Named by its number, so that a runtime can tell it is not root.
RUN groupadd --gid 10001 xrio && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin xrio
USER 10001:10001
WORKDIR /home/xrio

# Off loopback, the Engine listens only with a server's key, given in
# XRIO_API_KEY when the container starts, and refuses to start without one.
ENV PATH=/opt/xrio/bin:${PATH} \
  XRIO_BROWSER_PATH=/opt/xrio/browser/chrome \
  XRIO_LOCATION_DATABASE=/opt/xrio/dbip-city-lite.mmdb \
  XRIO_HOST=0.0.0.0 \
  XRIO_PORT=8080
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/xrio-start"]
CMD ["serve"]

# What the image was built from, in its configuration, where
# check-archive.py reads it without running the image: the commit build.sh
# was given, the SHA-256 of each input, each one a step above checked the
# file against, and the SHA-256 of the location database's download, the
# gzip file build.sh checked and unpacked, which a release's pin names.
# Last, so that a new commit rebuilds no layer.
ARG XRIO_REVISION
ARG XRIO_VERSION
ARG XRIO_PACKAGE_SHA256
ARG BROWSER_ARCHIVE_SHA256
ARG LOCATION_DATABASE_SHA256
ARG LOCATION_DATABASE_DOWNLOAD_SHA256
LABEL org.opencontainers.image.revision="${XRIO_REVISION}" \
  org.opencontainers.image.source="https://github.com/xrio-dev/xrio" \
  org.opencontainers.image.licenses="AGPL-3.0-only" \
  com.xrio.source.ghcr="ghcr.io/xrio-dev/xrio:${XRIO_VERSION}-source" \
  com.xrio.source.docker-hub="docker.io/xriodev/xrio:${XRIO_VERSION}-source" \
  com.xrio.source.release="https://github.com/xrio-dev/xrio/releases/download/v${XRIO_VERSION}/xrio-image-${XRIO_VERSION}-source.tar.xz" \
  com.xrio.package.sha256="${XRIO_PACKAGE_SHA256}" \
  com.xrio.browser-archive.sha256="${BROWSER_ARCHIVE_SHA256}" \
  com.xrio.location-database.sha256="${LOCATION_DATABASE_SHA256}" \
  com.xrio.location-database-download.sha256="${LOCATION_DATABASE_DOWNLOAD_SHA256}"
