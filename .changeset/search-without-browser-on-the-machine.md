---
"xrio-ai": minor
---

Searches without a proxy now read the first `bing` results page without a browser on macOS and Windows too, and with a browser other than Xrio Browser: wherever Sessions present the machine rather than a Persona. Before, those Searches were always read in a browser.

There, the page's URL carries the browser's own first language and the Exit IP's country, as the Engine's Sessions present them. The client still sends a Windows desktop Chrome user agent on every system: as measured, a macOS one got the search engine's larger page, which took several times as long to read. With Xrio Browser on Linux, where Sessions present a Persona, nothing changes.
