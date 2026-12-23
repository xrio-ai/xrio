---
"xrio-ai": patch
---

A page whose body draws only a frame filling it, and that goes on to another document after its own was read and before its frame was, is now judged on the document it settles on, however many times it goes on so, as the other reads of a page that changes already were: it is read again at once the first time, then 50 ms after each read. Before, the third time it did so, the document it had left was judged as the page, a shell that draws only its frame: the request then gave that page as `empty`, waited for content that its next document already held, or tried again in a new Session from the start. A page that never stops doing so now ends with a `Timeout` that says so, "went on replacing its document as it was read, for the whole of the page's time, so no read of it ended", where it gave an `empty` page with nothing said. A page that does not do this is sent the same commands as before.
