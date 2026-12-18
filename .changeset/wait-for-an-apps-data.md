---
"xrio-ai": patch
---

A page fetched in a browser Mode with no wait condition and no actions is read once its network has gone idle, so that a page an app draws from data it asks for after it loads comes back with that content rather than its frame alone. A page drawn in its own document is read as soon as before, and one that keeps a request open is waited on for at most 5 seconds.
