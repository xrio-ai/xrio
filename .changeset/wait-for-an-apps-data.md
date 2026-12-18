---
"xrio-ai": patch
---

A page fetched in a browser Mode with no wait condition and no actions is read once its network has gone idle, so that a page an app draws from data it asks for after it loads comes back with that content rather than its frame alone. So is a page it goes on to meanwhile, and an app a passed check puts in its place. A page drawn in its own document that asks for nothing more after it loads is read as soon as before; one that keeps a request open, as a stream of updates does, is waited on for at most 5 seconds more.
