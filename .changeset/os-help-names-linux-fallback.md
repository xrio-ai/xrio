---
"xrio-ai": patch
"xrio-contract": patch
"xrio-sdk": patch
---

The description of a request's `persona.os`, which the REST API's document and the MCP server's fetch, batch and crawl tools serve, the help of `--os`, for `xrio fetch`, `xrio batch` and `xrio crawl`, and the Python SDK's description of a Persona's `os` now say what a Session presents on a Linux machine that fits no Windows device of Xrio Browser's Persona library but fits a Linux one: Linux, where no operating system is asked for, and a refusal with `invalid_request`, where `windows` is. The help and the Python SDK said Windows on Linux alone, and the served description said nothing of a request without one. Sessions present as before.
