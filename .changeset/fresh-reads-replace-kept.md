---
"xrio-ai": minor
---

A fresh read, a Fetch with a `maxAgeMs` of 0, now replaces the result cached for the same request, when one is cached and the fresh read's Verdict is `ok`, so that the next request that allows a maximum age gets the newer read instead of the one it replaced. A fresh read that fails, is blocked or reads an empty page leaves the cached result as it was, and a fresh read of a request with no cached result caches nothing, as before. To keep fresh reads from changing a cache that other requests read, run them on an Engine with a state directory of its own.
