---
"xrio-ai": minor
"xrio-contract": minor
---

A page that draws a CAPTCHA over itself, which Xrio never solves, now gets 8 seconds to pass by itself before the Retry Rules' next action, not 15, so more of the request's time is left for a new Session. Of 181 waits on such a CAPTCHA measured on real sites, 166 ran out the whole 15 seconds and never cleared; the 15 that cleared did so within 6 seconds, all but two. The new Retry Rules setting `drawnCaptchaWaitMs` (8,000 by default, `drawn_captcha_wait_ms` in the Python SDK) sets this wait; 15,000 restores the old one. `waitMs` still sets every other wait: on a refusal, a check page, a CAPTCHA the page names but does not draw, and an empty page.
