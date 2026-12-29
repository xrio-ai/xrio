---
"xrio-ai": patch
---

On Windows, `xrio update` recognizes and updates an install laid out as `install.sh` lays one out: a folder holding the npm prefix `npm`, with the command in `bin` beside it, where that command is `xrio.exe` or `xrio.cmd`. Before, it took such an install for one it could not tell and updated nothing. The commands it prints on Windows, as when npm or the browser's install fails, now name that command by its path, are written for a shell, and say which: for such an install, PowerShell, with `&` before a quoted program; for any other, Command Prompt, in double quotes. With `--browser-only`, its retry names such an install's own command too. Before, they were quoted for a POSIX shell, and a quoted path failed to run.
