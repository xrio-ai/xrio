---
"xrio-ai": patch
"xrio-contract": patch
---

A page read in `http` Mode with the Verdict `error` is now tried in a browser when a request in `auto` can escalate. Some sites serve a page with status 200 that says only that something went wrong to a request that runs no script, and the real page to a browser. The default Retry Rule for `error` is now `new-exit`, `escalate`: a request in `auto` that started in `http` takes one new exit there, as before, and if the page fails again, or at once where Sessions go Direct and have no other exit, moves to `headless`, where it used to take new exits in `http` until its attempts ran out and return the failed page. In `headless` or `headed`, the default rule still takes new exits alone, whether a request leaves it out or gives it. A request's own `error` rule is followed in every Mode as it orders.
