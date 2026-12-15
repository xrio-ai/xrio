---
"xrio-ai": minor
---

The first release of Xrio, for Linux x64 and macOS arm64. The `xrio` command runs the Engine, which fetches pages, searches the web, and maps and crawls sites in Xrio Browser 159.0.8154.59, the build `xrio browser install` installs. The Engine is reached through the command, its REST API, the TypeScript SDK `xrio-sdk` and the Python SDK `xrio`, and `xrio-contract` holds the schemas they share. The Engine reads the list of Xrio Browser releases once a day and warns while it names a newer security build; `--release-check false` turns that off.
