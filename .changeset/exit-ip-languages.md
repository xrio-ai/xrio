---
"xrio-ai": patch
---

`directExitIpMaxAgeMs`'s description, in `xrio config schema` and `--direct-exit-ip-max-age-ms`'s help, and the skill's line on `--location-database` now say that a Session takes languages from its Exit IP's country only when it presents a Persona. A Session that presents the machine keeps the browser's own languages, and takes only the time zone, when the location database has one.
