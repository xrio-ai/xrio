# Xrio

Xrio is an open-source scraping and search engine for AI agents, built on its own Chromium. It is in early development: today it fetches a single page, and nothing here is ready to use yet.

## Requirements

Node `^24.22.1 || >=26.12.1`, the range the workspace, the `xrio` command, the contract package and the TypeScript SDK declare in their manifests. On releases outside it, `JSON.parse` can read a key written as one escaped character as a backslash, which gives wrong data and no error, so the `xrio` command refuses to start on them, saying why. Setting `XRIO_SKIP_NODE_CHECK=true` runs it on such a release anyway. On macOS and Windows the Engine needs Node 26.12.1 or later: it learns which user each connection to a Session's proxy port comes from through Node's `node:ffi`, which Node 24 does not have, and on an older Node it does not start, saying so. The TypeScript SDK, which runs in its caller's process, checks nothing: a package manager warns of the range when it installs the SDK.

## License

The Engine, the `xrio` command and Xrio Browser are licensed under the [GNU Affero General Public License v3.0 only](LICENSE). The contract package, the TypeScript SDK and the Python SDK are licensed under the MIT License ([the contract](packages/contract/LICENSE), [the TypeScript SDK](packages/sdk/LICENSE), [the Python SDK](sdks/python/LICENSE)). Each patch in `patches/` keeps the license of the npm package it patches, and `infra/ci-runner/seccomp.json` is Docker's default seccomp profile (Apache-2.0, from `moby/moby` at `docker-v29.1.3`) with one rule added. The Xrio name and logo are not covered by these licenses.

Xrio finds where an IP address is with [IP Geolocation by DB-IP](https://db-ip.com), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
