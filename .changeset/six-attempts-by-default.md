---
"xrio-ai": minor
"xrio-contract": minor
---

A Fetch now makes up to 6 attempts by default, not 4 (`maxAttempts` in the Retry Rules, `max_attempts` in the Python SDK). The request's time still bounds every attempt, so this only gives a page that a site keeps refusing more Sessions while its time lasts: on such a site, refused Fetches had run out of their 4 attempts 36 to 49 seconds into 60, while later Sessions there got the page about 4 times in 10. A Fetch that keeps being refused can now send the site up to two more requests. In `auto` where `headed` is available, as on Linux with Xvfb, a refused page that starts in `http` used to end in `headless`; it now reaches `headed` at its fifth attempt. A refused page that starts in `headless`, as one in `auto` does by default, reaches `headed` as before, and now gets up to two more attempts there. Setting `maxAttempts` to 4 restores the old limit.
