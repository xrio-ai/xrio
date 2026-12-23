---
"xrio-ai": patch
---

On Windows, three things a user met on the first commands are fixed. An empty console window titled with Node's path no longer stays on the desktop while the background Engine runs after `xrio fetch`, `xrio mcp` or any other command that starts one. Node's warning that FFI is an experimental feature no longer prints on `xrio browser install`, `xrio serve` or any other command; every other Node warning still prints. And every JSON answer the Engine sends its clients now says it is UTF-8 (`application/json; charset=utf-8`), so Windows PowerShell 5.1's `Invoke-RestMethod` shows text outside ASCII, such as accented letters, as written, where before it read it as Latin-1. Clients that read JSON by its type read answers as before.
