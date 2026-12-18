---
"xrio-ai": patch
---

`directExitIpMaxAgeMs`'s description, in `xrio config schema` and `--direct-exit-ip-max-age-ms`'s help, and the skill's line on `--location-database` now say that a Session takes its languages from its Exit IP only when it presents a Persona. A Session that presents the machine takes the time zone alone and keeps the browser's own languages.
