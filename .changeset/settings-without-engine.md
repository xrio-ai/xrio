---
"xrio-ai": patch
---

`xrio` starts sooner again. A command reads its settings without loading the Engine's runtime, the Engine, its Fetcher and Session Pool and the content package, which every command loaded before it ran: the modules `xrio search` reaches by its static imports, as the bundler reads them, are 666 where they were 1,057. On a Linux server, from the command's start to its first connection to the Engine, on loopback, before its lookup's two requests and the Search's own, `xrio search` took a median of 116.3 ms, against 135.1 ms before, and bare `node -e 0` 14.3 ms. A command given a Proxy Source loads the Session Pool to check it, as before.
