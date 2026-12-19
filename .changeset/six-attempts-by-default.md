---
"xrio-ai": minor
"xrio-contract": minor
---

A Fetch now makes up to 6 attempts at a page by default, not 4 (`maxAttempts` in the Retry Rules, `max_attempts` in the Python SDK). The request's time still bounds every attempt, so this gives a Fetch more attempts only while its time lasts: after a refusal; through a Proxy Source, after a page that failed or did not answer in time, which takes a new exit; and after an attempt the browser failed. On a site that refuses most Sessions, refused Fetches were seen to run out of their 4 attempts with time left, while later Sessions there still got the page.

What changes for a Fetch that keeps failing:

- Up to two more attempts. Each loads the page again, most in a new Session, and sends the site the requests a load sends; an attempt the browser fails before the page is asked for sends none.
- Where another action of the Retry Rules can follow, a wait on a block lasts at most `waitMs`, or `drawnCaptchaWaitMs` on a CAPTCHA drawn over the page, and none once such a wait has expired in the Fetch; and while a `timeout` can be followed by another attempt, as through a Proxy Source under the default rules, the page's first answer gets half of the time left. So these now hold on a fourth attempt that another can follow, and the last attempt, when the Fetch reaches it, is the sixth.
- In `auto` where `headed` is available, as on Linux with Xvfb, a page that starts in `http` and is refused or shown a CAPTCHA on every attempt used to end in `headless`; while its time lasts, it now reaches `headed` at its fifth attempt. A page that starts in `headless`, as one in `auto` does unless its Site is pinned to another Mode or its Playbook starts it in `http`, reaches `headed` as before, and now has up to two more attempts there, time allowing.

Setting `maxAttempts` to 4 restores the old limit.
