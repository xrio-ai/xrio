---
"xrio-ai": patch
---

The help of `--site-honor-retry-after`, the `siteLimits.honorRetryAfter` key's description in `xrio.yaml`'s schema, and the skill file now say plainly that a 429's or a 503's `Retry-After` holds the Site once honoring is on, with or without a backoff. With it off, as by default, a Site's errors hold it by the backoff alone, if one is set. Only the wording changes.
