---
"xrio-ai": minor
"xrio-contract": minor
---

A page read in `http` Mode with the Verdict `error` is now tried in a browser when a request in `auto` can escalate. Some sites serve a page with status 200 that says only that something went wrong to a request that runs no script, and the real page to a browser. The Retry Rules' `error` field now has no default value in the contract: a request that leaves it out is sent without it, and the Engine then takes `new-exit`, then `escalate`, with `escalate` from `http` alone. So a request in `auto` that started in `http` takes one new exit there, as before, and if the page fails again, or at once where Sessions go Direct and have no other exit, moves to `headless`, where it used to take new exits in `http` until its attempts ran out and return the failed page. In `headless` or `headed`, a page takes new exits alone, as before. An `error` rule a request gives is followed in every Mode as it orders. To keep the old behavior, give `retryRules.error` as `["new-exit"]`. A `RetryRules` built in code, or a request decoded, no longer holds `error` unless it was given; `errorRuleByDefault` holds the rule the Engine applies.
