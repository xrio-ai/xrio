# xrio-ai

## 0.1.1

### Patch Changes

- b27872a: `xrio browser install` and `xrio browser update` say what a Linux system lacks. Where the `xz` command is missing, they stop before downloading and name the package that provides it. Where Xrio Browser cannot start for missing shared libraries, they name each one, give the `apt-get` line that installs them, and point servers to the Docker image. A failed install says it kept the build `xrio` ran only where there was one.

## 0.1.0

### Minor Changes

- df52082: The first release of Xrio, for Linux x64 and macOS arm64. The `xrio` command runs the Engine, which fetches pages, searches the web, and maps and crawls sites in Xrio Browser 159.0.8154.59, the build `xrio browser install` installs. The Engine is reached through the command, its REST API, the TypeScript SDK `xrio-sdk` and the Python SDK `xrio`, and `xrio-contract` holds the schemas they share. The Engine reads the list of Xrio Browser releases once a day and warns while it names a newer security build; `--release-check false` turns that off.

### Patch Changes

- a88af0d: On macOS, a Session's first path over a canvas no longer stalls about 100 ms only when no other Session drew over a canvas of that format first, a difference by which one Session could tell whether another had.
