---
"xrio-ai": minor
"xrio-contract": minor
---

Once a wait on a CAPTCHA drawn over the page runs out in a fetch, a later attempt of that fetch that draws one, its last attempt included, ends at once rather than waiting: the page is read as `captcha`, and the Retry Rules go straight on to their next action, so the next Session gets more of the request's time to load the page. When no action can follow, as on a fetch's last attempt, the fetch ends as `captcha` at once. The first such wait in a fetch still lasts `drawnCaptchaWaitMs` (8,000 by default), and a wait that cleared, ending on a page no longer read as a block, does not count; one whose CAPTCHA goes and leaves a refusal does. Of 944 fetches measured on real sites, 74 waits came after an earlier one in the same fetch had run out, and none of them cleared; every wait that cleared was its fetch's first. No setting changes this: a larger `drawnCaptchaWaitMs` lengthens only the waits taken until one expires, and does not bring back a wait after that. A caller who relies on a wait in every Session keeps the previous release.
