---
"xrio-ai": minor
"xrio-contract": minor
"xrio-sdk": minor
---

A Fetch that ends with the error `Blocked` now carries the page the site refused by default, in the error's `page`: what the site answered in place of the page asked for, in the request's Formats, with its Screenshot when the request asks for one. A caller can then read why it was turned away without asking again. This is a breaking change to a default. `blockedPage` is now `true` unless a request sets it, for a Fetch of one URL or of several, and for each page of a Batch or a Crawl, whose jobs keep the refused page with the page's error. The text is never in `data`, so a caller that reads only results gets what it got before. Set `blockedPage: false`, or `blocked_page=False` in the Python SDK, to leave the page out as before.

The MCP server's `fetch` tool gives a refused page after a line that says the site refused the page and that what follows is what it answered in its place, not the page's content, with a `Refused page` line in the header. `xrio fetch` now writes a refused page by default to standard error, between a line that says what it is and a line that ends it, before the block's own line. Standard output stays empty and the exit code stays 8, as before. `--blocked-page`, given, writes it to standard output and its Screenshot to `--screenshot`'s file, as before. `--no-blocked-page` leaves it out. `xrio batch` and `xrio crawl` keep it unless `--no-blocked-page` is given.
