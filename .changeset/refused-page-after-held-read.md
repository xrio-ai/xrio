---
"xrio-ai": patch
---

A request that ends `Blocked` now carries the page the site refused also when the browser stops answering reads of that page during the Retry Rules' wait on it, as a busy machine or a page whose scripts never yield can make it. The wait's last read was then given up at the very moment the page's Formats had to be made by, so the error came without the page, and the Engine's log said its Formats were not made by the time kept for them. The Formats now have a quarter of the tenth of `timeoutMs` kept for reading and rendering after that last read, 250 ms of a 10,000 ms request, and the request's time limit is unchanged. A request that is not refused is not affected.
