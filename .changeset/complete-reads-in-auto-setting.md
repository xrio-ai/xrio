---
"xrio-ai": minor
---

A new setting, `--complete-reads-in-auto`, with the variable `XRIO_COMPLETE_READS_IN_AUTO` and the key `completeReadsInAuto` in `xrio.yaml`, lets `auto` return a page before the browser has read it, from the page's main document read as `http` Mode reads one, when a score is confident that read holds the page. It is `off` by default; its values are `strict`, `high`, `balanced` and `eager`, and `high-body-end`, `balanced-body-end` and `eager-body-end`, each described, with its measured figures, in the notes on the two ways it decides. It is a setting of the Engine, so it applies to every request in `auto` the Engine serves, from `xrio fetch`, the REST API, the SDKs and the MCP server alike. A page returned so has `meta.mode` `http`. A file found in the working directory may not set it. Nothing is returned early through a proxy, and an Engine started with both warns once, as it starts, that the setting does nothing there.
