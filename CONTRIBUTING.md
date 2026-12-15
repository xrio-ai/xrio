# Contributing

Xrio does not accept outside contributions yet.

Issues are welcome: bug reports, questions and ideas all help. Pull requests from outside the project are closed, with thanks, without being reviewed or merged.

This will change once Xrio is ready to take contributions, and this file will then say how.

## Licenses and notices

For anyone who changes this repository: how its files state their licenses, and what checks them.

The repository patches no npm package today; a patch of one would keep that package's license, and the notices of the `xrio` command's package name it beside the package.

Each of Xrio's own source files names its license in an `SPDX-License-Identifier` line, and each patch to Xrio Browser in its `License:` trailer. Material from other projects that this repository holds keeps its own license, as `infra/ci-runner/seccomp.json` does, Docker's default seccomp profile (Apache-2.0, from `moby/moby` at `docker-v29.1.3`) with one rule added. [NOTICE](NOTICE) lists each such file or folder, with its holder, its license and where the license's text is.

Each npm package and the Python package built from this repository carries its `LICENSE` and a `NOTICE` that names its copyright holder. The package of the `xrio` command bundles the npm packages it runs, so it also carries `THIRD_PARTY_NOTICES.txt`, with the license and notice of each of them, of code they embed from other projects and of code they say they adapted from other projects; and its `NOTICE` names the other material it bundles. The Docker image built from `infra/image/` installs that package, so it carries the same files, in `/opt/xrio/lib/node_modules/xrio-ai/`.

`pnpm check` fails on a source file of Xrio's own, as Git tracks it, without its SPDX line; on a patch to Xrio Browser without its `License:` and `Verified-By:` trailers; on a file that states another project's license, in its SPDX line, its `License:` trailer or as a `LICENSE`, and that `NOTICE` does not name; and on a file of Xrio's own packages that the `xrio` command's package bundles under another project's license and that has no part in that package's `NOTICE`. These checks of the repository's own files read Git's list of the files it tracks, so they run only in a Git checkout: in a copy without Git's data they skip, and in CI they fail. `pnpm check` also packs the contract and the TypeScript SDK, and fails when either lacks its `LICENSE` or `NOTICE`. CI checks the Python SDK's archives for the two files, and packs the `xrio` command's package and fails when it lacks them, `THIRD_PARTY_NOTICES.txt` or `cmaps/LICENSE`, the license of the character maps it carries. The build of that package fails on a bundled package whose license is not one the build allows or whose license text it cannot find, and on a comment, in a bundled file of an npm package or in the source text its source map holds, that credits another project in one of the forms the build knows, as "adapted from" or "copied from", and gives that project's address, where the build holds neither that project's notice nor the reason it needs none.
