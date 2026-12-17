---
"xrio-ai": minor
---

On macOS and Windows, and with a browser other than Xrio Browser, wherever Sessions present the machine rather than a Persona, a Search without a proxy can now read its first `bing` results page without a browser, as it already could on Linux. Before, those Searches were always read in a browser. The same Searches qualify as on Linux, once a Session has shown the exit's language and country, and a page that can't be used that way is still read in a browser in the same Search.

There, the page's URL carries the browser's own first language and the Exit IP's country, as the Engine's Sessions present them. The client still sends a Windows desktop Chrome user agent on every system: as measured, a macOS one got the search engine's larger page, which took several times as long to read. With Xrio Browser on Linux, where Sessions present a Persona, nothing changes.
