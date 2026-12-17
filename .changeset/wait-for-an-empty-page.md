---
"xrio-ai": patch
"xrio-contract": patch
---

A page that a browser Mode reads before its scripts have filled it is no longer returned at once as an empty result. The default Retry Rule for `empty` is now `escalate`, `wait`, `new-session`: a request in `auto` still moves an empty page from `http` to `headless` first; in `headless` or `headed`, the Fetch then reads the page again until it has words, for at most `waitMs` (15 seconds by default), and returns it as soon as it does; and a page still empty after that is loaded once more in a new Session, waited on the same way, and then returned as `empty`. So a page that stays blank costs two waits of `waitMs`, never the request's whole time. A request may now give `wait` in its own `empty` rule. After an `empty` page, `wait`, `new-session` and `new-exit` run only in a browser Mode, and `new-session` and `new-exit` at most once in each Mode, a request's own rule included; `http` still only escalates. An empty image or other document a browser shows that is no HTML page takes no action, as a PDF with no text does.
