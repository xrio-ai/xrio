# Xrio

Xrio is an open-source scraping and search engine for AI agents, built on its own Chromium. It is in early development: it fetches pages, searches the web, and maps and crawls sites, but nothing here is ready to use yet.

The full documentation is at https://xrio.com/docs.

## Requirements

Node `^24.22.1 || >=26.12.1`, the range the workspace, the `xrio` command, the contract package and the TypeScript SDK declare in their manifests.

- On a release outside that range, `JSON.parse` can read a key written as one escaped character as a backslash, giving wrong data and no error, so the `xrio` command refuses to start, saying why. `XRIO_SKIP_NODE_CHECK=true` runs it anyway.
- On macOS and Windows the Engine needs Node 26.12.1 or later, for `node:ffi`, through which it learns which user each connection to a Session's proxy port comes from. On an older Node it does not start, saying so.
- On Windows the `xrio` command needs Node 26.12.1 or later for every command, since it reads through `node:ffi` who owns the state directory, the browser directory and the folders they are in: by default, Windows lets a folder's owner change its access list whatever the list says. On an older Node it refuses to start, and `XRIO_SKIP_NODE_CHECK` does not change that.
- The TypeScript SDK runs in its caller's process and checks no release; a package manager warns of the range when it installs it. On Windows, a client given no key for an Engine it reaches directly on this machine's loopback, with no proxy that could carry the request, reads the key file through `node:ffi`, and on a Node without it asks to be given the key.

A manifest's range cannot name a system, so it does not state the macOS and Windows minimum.

## The release check

An Engine that runs Xrio Browser reads the list of its releases once a day at most, among the Engines on one state directory that read the same list, and warns while it names a security build newer than the browser the Engine runs. The read is one `GET` of `https://raw.githubusercontent.com/xrio-ai/xrio/release-list/release-list.json`, or of the list `--release-list` names, over this machine's own connection, not through the browser, a Session or the Proxy Source, with no header but the host's and the connection's: the list's host sees this machine's address. It is on by default; `--release-check false`, `XRIO_RELEASE_CHECK=false`, or `releaseCheck: false` in the user's own `xrio.yaml` or the one `--config` names, turns it off. A working directory's `xrio.yaml` may not set it.

## Contributing

Outside contributions aren't accepted yet. Issues are welcome, and outside pull requests are closed with thanks; [CONTRIBUTING.md](CONTRIBUTING.md) says more.

## License

The Engine, the `xrio` command and Xrio Browser are licensed under the [GNU Affero General Public License v3.0 only](LICENSE). The contract package, the TypeScript SDK and the Python SDK are licensed under the MIT License ([the contract](packages/contract/LICENSE), [the TypeScript SDK](packages/sdk/LICENSE), [the Python SDK](sdks/python/LICENSE)). The repository patches no npm package today; a patch of one would keep that package's license, and the notices of the `xrio` command's package name it beside the package. The Xrio name and logo are not covered by these licenses.

Each of Xrio's own source files names its license in an `SPDX-License-Identifier` line, and each patch to Xrio Browser in its `License:` trailer. Material from other projects that this repository holds keeps its own license, as `infra/ci-runner/seccomp.json` does, Docker's default seccomp profile (Apache-2.0, from `moby/moby` at `docker-v29.1.3`) with one rule added. [NOTICE](NOTICE) lists each such file or folder, with its holder, its license and where the license's text is.

Each npm package and the Python package built from this repository carries its `LICENSE` and a `NOTICE` that names its copyright holder. The package of the `xrio` command bundles the npm packages it runs, so it also carries `THIRD_PARTY_NOTICES.txt`, with the license and notice of each of them, of code they embed from other projects and of code they say they adapted from other projects; and its `NOTICE` names the other material it bundles. The Docker image built from `infra/image/` installs that package, so it carries the same files, in `/opt/xrio/lib/node_modules/xrio-ai/`.

`pnpm check` fails on a source file of Xrio's own, as Git tracks it, without its SPDX line; on a patch to Xrio Browser without its `License:` and `Verified-By:` trailers; on a file that states another project's license, in its SPDX line, its `License:` trailer or as a `LICENSE`, and that `NOTICE` does not name; and on a file of Xrio's own packages that the `xrio` command's package bundles under another project's license and that has no part in that package's `NOTICE`. These checks of the repository's own files read Git's list of the files it tracks, so they run only in a Git checkout: in a copy without Git's data they skip, and in CI they fail. `pnpm check` also packs the contract and the TypeScript SDK, and fails when either lacks its `LICENSE` or `NOTICE`. CI checks the Python SDK's archives for the two files, and packs the `xrio` command's package and fails when it lacks them, `THIRD_PARTY_NOTICES.txt` or `cmaps/LICENSE`, the license of the character maps it carries. The build of that package fails on a bundled package whose license is not one the build allows or whose license text it cannot find, and on a comment, in a bundled file of an npm package or in the source text its source map holds, that credits another project in one of the forms the build knows, as "adapted from" or "copied from", and gives that project's address, where the build holds neither that project's notice nor the reason it needs none.

Xrio finds where an IP address is with [IP Geolocation by DB-IP](https://db-ip.com), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
