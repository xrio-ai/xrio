---
"xrio-ai": patch
---

A page fetched in a browser Mode with no wait condition and no actions, judged to have content, is waited on until its network has gone idle, or for at most 5 seconds, and read again once its network is idle or that wait ends, so that a page an app draws from data it asks for after it loads comes back with that content rather than its frame alone. A page that is leaving for another as its network goes idle is waited on until the other arrives, within the same 5 seconds. A page it goes on to, and an app a passed check puts in its place, are waited on and read again the same way. A page with no content is left to the Retry Rules' own wait for it, as before. A page drawn in its own document that asks for nothing more after it loads is read as soon as before; one that keeps a request open, as a stream of updates does, is waited on for at most 5 seconds more.
