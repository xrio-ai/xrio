<div align="center">
  <img src=".github/assets/xrio.svg" alt="Xrio logo" width="96" height="96">
  <h1>Xrio</h1>
  <p>Fetch, search, map and crawl the web for AI agents, with Xrio Browser, its own Chromium.</p>
  <p>
    <a href="https://xrio.com">Website</a>
    ·
    <a href="https://xrio.com/docs">Documentation</a>
  </p>
</div>

## What it is

Xrio gives AI agents the web as tools they can call: fetch a page as clean Markdown, search the web, map a site's URLs, and crawl a whole site as a background job. Use it from the `xrio` command, its REST API, its MCP server, or the TypeScript and Python SDKs. Pages that need a browser load in Xrio Browser, Xrio's own build of Chromium, which Xrio installs and runs for you.

## Install

```sh
curl -fsSL https://xrio.com/install.sh | bash
```

Or install each part yourself:

```sh
# The xrio command, then Xrio Browser
npm install -g xrio-ai
xrio browser install

# The Python SDK
pip install xrio

# The Engine and its REST API, as a Docker image
docker pull ghcr.io/xrio-ai/xrio:0.1.0
```

The image needs a server key and a seccomp profile to run: [Install](https://xrio.com/docs/install#docker) gives the whole `docker run` command.

To update an install made by the script or by `npm install -g` later, run `xrio update`: it stops the Engine, installs the newest `xrio-ai` with npm, then the build of Xrio Browser that release pins. `xrio update --check` says what is newer and changes nothing.

## First command

```sh
xrio fetch https://example.com/
```

It prints the page's main content as Markdown. [Getting started](https://xrio.com/docs/getting-started) goes on to search, map and the REST API.

## Requirements

- Linux x64 or macOS on Apple silicon; Windows comes later.
- Node `^24.22.1 || >=26.12.1`, the range the packages declare, and 26.12.1 or later on macOS.
- On Linux, `xz` and `libatomic.so.1`, which the installer checks for.
- On a Linux server or in a container, also the shared libraries Xrio Browser links against, which desktop systems have; [Requirements](https://xrio.com/docs/install#requirements) lists them with the line that installs them, and the Docker image `ghcr.io/xrio-ai/xrio` brings them.

[Requirements](https://xrio.com/docs/install#requirements) explains each.

## What Xrio sends on its own

Once a day at most, for each release list and state directory, the Engine reads Xrio Browser's public release list over this machine's own connection, to warn when a newer security build is out. It is on by default, and `--release-check false` turns it off. Sessions also learn their Exit IP, the address sites see them come from, by asking Xrio's IP echo endpoint, `https://ip.xrio.com`, over the Session's own route; `--echo-endpoint` names another. Each Session through a proxy asks it. Without a proxy, a Session reuses the Exit IP a Session without one learned within the last hour, which `--direct-exit-ip-max-age-ms` changes, and asks only when none did, as for the first Session or after a check that learned none. [Configuration](https://xrio.com/docs/configuration#settings-reference) covers these settings.

`xrio update` reads the npm registry, `https://registry.npmjs.org/`, only when it runs: the manifest of `xrio-ai`'s newest release, and, where that release is newer, its package, for the build of Xrio Browser it pins, which npm then installs, unless `--check` was given or the update stops before npm runs, as for a release that doesn't run on this Node. `xrio update --browser-only` reads neither.

## Contributing

Outside contributions aren't accepted yet, but issues are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

- The Engine, the `xrio` command and Xrio Browser: [AGPL-3.0-only](LICENSE).
- The contract package and the TypeScript and Python SDKs: MIT ([contract](packages/contract/LICENSE), [TypeScript SDK](packages/sdk/LICENSE), [Python SDK](sdks/python/LICENSE)).
- Material from other projects keeps its own license, as [NOTICE](NOTICE) lists. Each package carries its own notice: [`xrio-ai`](apps/xrio/NOTICE), which also carries `THIRD_PARTY_NOTICES.txt` for the packages it bundles, [`xrio-contract`](packages/contract/NOTICE), [`xrio-sdk`](packages/sdk/NOTICE) and [the Python SDK](sdks/python/NOTICE).
- The Xrio name and logo are not covered by these licenses.

Xrio finds where an IP address is with [IP Geolocation by DB-IP](https://db-ip.com), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
