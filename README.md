[![Xrio. Give your agent the web.](.github/assets/banner.svg)](https://xrio.com)

<p align="center">
  <a href="https://www.npmjs.com/package/xrio-ai"><img alt="xrio-ai on npm" src="https://img.shields.io/npm/v/xrio-ai?logo=npm&amp;label=npm&amp;color=cfea6a"></a>
  <a href="https://pypi.org/project/xrio/"><img alt="xrio on PyPI" src="https://img.shields.io/pypi/v/xrio?logo=pypi&amp;logoColor=white&amp;label=PyPI&amp;color=cfea6a"></a>
  <a href="https://github.com/xrio-ai/xrio/pkgs/container/xrio"><img alt="Published GHCR image tag" src="https://ghcr-badge.egpl.dev/xrio-ai/xrio/latest_tag?label=GHCR&amp;color=%23537a16"></a>
  <a href="https://github.com/xrio-ai/xrio/actions/workflows/ci.yml"><img alt="CI on main" src="https://img.shields.io/github/actions/workflow/status/xrio-ai/xrio/ci.yml?branch=main&amp;label=CI"></a>
  <a href="https://xrio.com/docs/install#requirements"><img alt="Node versions for xrio-ai" src="https://img.shields.io/node/v/xrio-ai?label=Node&amp;color=cfea6a"></a>
  <a href="LICENSE"><img alt="xrio-ai license" src="https://img.shields.io/npm/l/xrio-ai?color=cfea6a"></a>
</p>

<p align="center">
  <a href="https://xrio.com/docs/getting-started">Quickstart</a> ·
  <a href="https://xrio.com/docs/mcp">MCP</a> ·
  <a href="https://xrio.com/docs/cli">CLI</a> ·
  <a href="https://xrio.com/docs/typescript-sdk">TypeScript</a> ·
  <a href="https://xrio.com/docs/python-sdk">Python</a> ·
  <a href="https://xrio.com/docs/rest-api">REST API</a>
</p>

**Xrio gets the real page where other tools get blocked.** It gives AI agents fast web search and clean Markdown, even from JavaScript apps.

## How Xrio compares

**Fetch: how often each tool returns the real page**

| Tool     | Real pages returned | Compared to Xrio |
| -------- | ------------------: | ---------------: |
| **Xrio** |           **95.5%** |                - |
| Gemini   |               47.4% |        Xrio 2.0× |
| Claude   |               41.0% |        Xrio 2.3× |
| ChatGPT  |               14.7% |        Xrio 6.5× |

December 2026 · [How we measured](.github/MEASUREMENTS.md)

**Search: how long each tool takes to return results**

| Tool     | Typical search time | Compared to Xrio |
| -------- | ------------------: | ---------------: |
| **Xrio** |           **0.6 s** |                - |
| Claude   |               1.7 s | Xrio 2.9× faster |
| Gemini   |               3.3 s | Xrio 5.5× faster |
| ChatGPT  |               3.5 s | Xrio 6.0× faster |

December 2026 · [How we measured](.github/MEASUREMENTS.md#search)

## Try it

Give your agent this prompt.

```text
Set up Xrio for yourself: read https://xrio.com/agents.md and follow it.
```

Or install Xrio and its browser yourself on Linux x64 or macOS with Apple silicon. On Windows x64, [install it with npm](https://xrio.com/docs/install#windows).

```sh
curl -fsSL https://xrio.com/install.sh | bash
```

Follow any PATH instructions the installer prints, then fetch a page as Markdown.

```sh
xrio fetch https://example.com/
```

## From a search to a whole site

Search for a topic, then use **Fetch** to read a result. You can wait for text to appear, click a button or take a screenshot.

```sh
xrio search "Python pathlib documentation"
xrio fetch https://docs.python.org/3/library/pathlib.html
```

Xrio Browser runs locally, tracks Chromium releases and keeps the browser version, language and time zone consistent across each page and its scripts. If a Fetch still ends in a block after any retries, Xrio returns a `blocked` error so your agent won't mistake a challenge for an answer.

- **Map** lists URLs from a site's links and sitemaps.
- **Batch** fetches a list of URLs you already have.
- **Crawl** starts at one URL and follows links to fetch pages across the site.

Batch and Crawl run in the background. [Follow a job](https://xrio.com/docs/rest-api#jobs-and-server-sent-events) to read pages as they arrive.

## Connect your agent

Give your MCP client the command `xrio` and the argument `mcp`. The [MCP server](https://xrio.com/docs/mcp#add-it-to-a-client) gives your agent the same tools, including job results.

Building an app? Use the [TypeScript SDK](https://xrio.com/docs/typescript-sdk) (`npm install xrio-sdk`), the [Python SDK](https://xrio.com/docs/python-sdk) (`pip install xrio`) or the [REST API](https://xrio.com/docs/rest-api).

## Install options

- **npm** requires Node `^24.22.1 || >=26.12.1`, the range supported on Linux. On macOS and Windows use 26.12.1 or later. Run `npm install -g xrio-ai`, then `xrio browser install`.
- **Linux** needs `xz`, `libatomic.so.1` and [the browser's shared libraries](https://xrio.com/docs/install#requirements).
- **Docker** includes the browser and its libraries. [Run the image](https://xrio.com/docs/install#docker) with a server key and the supplied seccomp profile.

See [network requests and updates](.github/NETWORK.md) for the browser security check, IP address lookup and `xrio update`.

## Contributing

Outside contributions aren't accepted yet, but issues are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

- The Engine, the `xrio` command and Xrio Browser: [AGPL-3.0-only](LICENSE).
- The contract package and the TypeScript and Python SDKs: MIT ([contract](packages/contract/LICENSE), [TypeScript SDK](packages/sdk/LICENSE), [Python SDK](sdks/python/LICENSE)).
- Material from other projects keeps its own license, as [NOTICE](NOTICE) lists. Each package carries its own notice: [`xrio-ai`](apps/xrio/NOTICE), which also carries `THIRD_PARTY_NOTICES.txt` for the packages it bundles, [`xrio-contract`](packages/contract/NOTICE), [`xrio-sdk`](packages/sdk/NOTICE) and [the Python SDK](sdks/python/NOTICE).
- The Xrio name and logo are not covered by these licenses.

Xrio finds where an IP address is with [IP Geolocation by DB-IP](https://db-ip.com), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
