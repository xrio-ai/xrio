---
"xrio-ai": minor
"xrio-contract": minor
---

A page that draws a CAPTCHA over itself, which Xrio never solves, now gets 8 seconds to pass by itself before the Retry Rules' next action, not 15, so more of the request's time is left for a new Session. Of 181 waits on such a CAPTCHA measured on real sites, 166 ran out the whole 15 seconds without clearing; of the 15 that cleared, 13 were logged as ending within 6 seconds, the final read of the page included, and 2 later, at 8.8 and 15.2 seconds. The new Retry Rules setting `drawnCaptchaWaitMs` (8,000 by default, `drawn_captcha_wait_ms` in the Python SDK) sets this wait. 15,000 restores the old default's wait; a request that sets `waitMs` keeps its old wait on a drawn CAPTCHA by setting `drawnCaptchaWaitMs` to the same value. `waitMs` still sets every other wait: on a refusal, a check page, a CAPTCHA the page names but does not draw, and an empty page. A wait on a block that no action of the Retry Rules can follow, such as a refusal with `maxAttempts: 1`, still lasts at most until the time the request gives the page runs out, and ends sooner if the block clears, whichever of the two settings applies.
