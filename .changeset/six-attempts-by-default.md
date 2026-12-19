---
"xrio-ai": minor
"xrio-contract": minor
---

A Fetch now makes up to 6 attempts at a page by default, not 4 (`maxAttempts` in the Retry Rules, `max_attempts` in the Python SDK). The request's time still bounds every attempt, so this gives a page more Sessions only while its time lasts: a page the site keeps refusing, and, through a Proxy Source, a page that keeps failing or not answering in time, which takes a new exit each time. In benchmark runs of v0.5.0, refused Fetches on a site that refused most Sessions had run out of their 4 attempts 36 to 49 seconds into 60, while later Sessions there got the page about 4 times in 10.

What changes for a Fetch that keeps failing:

- Up to two more attempts at the page, each a new load in a new Session, which sends the site the requests a load sends.
- An attempt that another can follow waits at most `waitMs` on a block, and gets half of its time left for the page's first answer. So the fourth attempt now does both as the first three do, and the last attempt, which waits on a block until the time runs out and has all of it for the first answer, is the sixth.
- In `auto` where `headed` is available, as on Linux with Xvfb, a page that starts in `http` and is refused or shown a CAPTCHA on every attempt used to end in `headless`; it now reaches `headed` at its fifth attempt. A page that starts in `headless`, as one in `auto` does unless its Site is pinned to another Mode or its Playbook starts it in `http`, reaches `headed` as before, and now has up to two more attempts there.

Setting `maxAttempts` to 4 restores the old limit.
