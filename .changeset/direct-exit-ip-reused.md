---
"xrio-ai": minor
---

Without a Proxy Source, a new Session no longer asks the IP echo endpoint for its Exit IP each time. Every such Session leaves from the machine's own address, so the Engine now reuses the Exit IP the last such check learned, with the country, timezone and languages that follow from it, for an hour by default, and a Fetch in a browser skips the check and its round trip. The new setting `directExitIpMaxAgeMs`, also `--direct-exit-ip-max-age-ms` and `XRIO_DIRECT_EXIT_IP_MAX_AGE_MS`, sets that time in milliseconds, and `0` checks every Session as before. A check that learned no Exit IP is never reused. The Engine does not watch the machine's network: after a change such as turning a VPN on, Sessions keep the Exit IP learned before it until that time has passed, so set a shorter time, or `0`, where the network changes often. Sessions through a Proxy Source each check their own exit, as before.
