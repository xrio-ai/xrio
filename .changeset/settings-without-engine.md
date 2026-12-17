---
"xrio-ai": patch
---

`xrio` starts sooner again. A command reads its settings without loading the Engine's runtime, the Engine, its Fetcher and Session Pool and the content package, which every command loaded before it ran: `xrio search` against a running Engine now loads 666 modules where it loaded 1,059. On a Linux server, with a warm Engine, a search's time from the command's start to its own first step, as its trace shows it, fell from a median of 134 ms to 114 ms. A command given a Proxy Source loads the Session Pool to check it, as before.
