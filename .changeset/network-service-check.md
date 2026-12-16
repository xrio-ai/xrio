---
"xrio-ai": patch
---

The Engine no longer stops serving every request after one page's WebRTC leaves the browser's network service stuck. Its browser check now also asks the network service, which loads every Session's pages. When the service does not answer within `--browser-answer-timeout-ms`, the browser is replaced and its open Sessions fail, as for a browser that stops answering. Before, the browser answered every check, while each request waited out its time and failed as a timeout of the site's.

A request whose page gets no answer at all now asks the browser's network service at once, which has 5 seconds to answer, or longer while a long message from the browser is still arriving. When the service does not answer, the request fails with an `internal` error that says the Engine's browser stopped loading pages, instead of a timeout of the site's, and the browser is replaced, so the next request starts on a new one. When it answers, the site's timeout stands.

`xrio status`, and `GET /v1/engine` as `lastBrowserCheck`, now say when the last browser check ran, which browser it checked and what it found.

On macOS, the Relay no longer refuses some of the browser's own connections when it could not read all of the Engine's sockets in one try: it makes up to three reads in total, and refuses as before when none is whole.
