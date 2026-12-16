---
"xrio-ai": patch
---

The Engine no longer stops serving every request after one page's WebRTC leaves the browser's network service stuck. Its browser check now also asks the network service, which loads every Session's pages. When the service does not answer within `--browser-answer-timeout-ms`, the browser is replaced and its open Sessions fail, as for a browser that stops answering. Before, the browser answered every check, while each request waited out its time and failed as a timeout of the site's. On macOS, the Relay no longer refuses some of the browser's own connections when it could not read all of the Engine's sockets in one try: it reads them again, up to three times, and refuses as before when no read is whole.
