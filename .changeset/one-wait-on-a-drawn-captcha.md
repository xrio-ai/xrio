---
"xrio-ai": patch
"xrio-contract": patch
---

Once a wait on a CAPTCHA drawn over the page runs out in a fetch, a CAPTCHA a later Session of that fetch draws is no longer waited on: the page is read as `captcha` at once, and the Retry Rules go straight on to their next action, so the next Session gets more of the request's time to load the page. The first such wait in a fetch still lasts `drawnCaptchaWaitMs` (8,000 by default), and a wait that ended with the CAPTCHA gone does not count. Of 944 fetches measured on real sites, 74 waits came after an earlier one in the same fetch had run out, and none of them cleared; every wait that cleared was its fetch's first. A larger `drawnCaptchaWaitMs` lengthens only those first waits, and does not bring back a wait in every Session.
