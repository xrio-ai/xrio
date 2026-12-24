---
"xrio-ai": patch
---

`xrio fetch` without `--json` now says each of a result's warnings on standard error, one `xrio:` line each, with what it means and the flag that reads the page again for what it may lack: `--full-page` where the main content holds under half of the words the page shows under its own heading, and a wait where the page showed little but its frame, with `--mode auto` for a command that asked for `http` Mode, which renders nothing to wait for. Until now plain `xrio fetch` showed none of them, though `--json`, the REST API, the SDKs and the MCP server carry them. Standard output and the exit code are as before; `--json` keeps them in `meta.warnings` alone, as before.
