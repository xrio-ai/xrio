---
"xrio-ai": minor
"xrio-contract": minor
---

A Fetch now makes up to 6 attempts at a page by default, not 4 (`maxAttempts` in the Retry Rules, `max_attempts` in the Python SDK). The request's time still bounds every attempt, so this gives a Fetch more attempts only while its time lasts, for whichever action the Retry Rules take next after any Verdict but `ok`, and after an attempt the browser failed. On a site that refuses most Sessions, refused Fetches were seen to run out of their 4 attempts with time left, while later Sessions there still got the page.

What changes for a Fetch that keeps failing:

- Up to two more attempts. Each can load the page again, most in a new Session, and send the site the requests a load sends; some send none, as one the browser fails, or one in `http` whose interception does not come up before the page's first answer is due.
- An attempt that another can follow keeps the shorter budgets such an attempt has: a wait on a block begins no new read of the page after `waitMs`, or `drawnCaptchaWaitMs` on a CAPTCHA drawn over the page, though a read under way then can end later, and takes no wait on a drawn CAPTCHA once such a wait has expired in the Fetch; and while a `timeout` can be followed by another attempt, as through a Proxy Source under the default rules, the page's first answer gets half of the time left. So a fourth attempt that another can follow now keeps them, and the last attempt, which has the rest of the time, is the sixth when the Fetch reaches it.
- In `auto` where `headed` is available, as on Linux with Xvfb, a page that starts in `http` and is refused or shown a CAPTCHA on every attempt used to end in `headless`; while its time lasts, it now reaches `headed` at its fifth attempt. A page that starts in `headless`, as one in `auto` does unless its Site is pinned to another Mode or its Playbook starts it in `http`, reaches `headed` as before, and now has up to two more attempts there, time allowing.

Setting `maxAttempts` to 4 restores the old limit.
