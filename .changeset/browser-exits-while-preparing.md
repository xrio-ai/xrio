---
"xrio-ai": patch
---

A request whose browser exits while its Session is being prepared, before its page is asked for, as a browser that exits soon after its launch does, is now tried again on a new browser, within the request's attempts and its time limit, and the Engine's log says so. Before, the request failed with `Internal`, "The browser: The browser closed the connection", though the next request loaded its page on a new browser. When the new browser exits too, the request fails at once with `Internal`, saying the browser could not be kept running. A browser that cannot be started at all fails the request as before, with why it could not start.
