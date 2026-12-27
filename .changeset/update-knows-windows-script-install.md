---
"xrio-ai": patch
---

On Windows, `xrio update` recognizes and updates an install laid out as `install.sh` lays one out: a folder holding the npm prefix `npm`, with the command in `bin` beside it, where that command is `xrio.exe` or `xrio.cmd`. The commands it prints name that command by its path. Before, it took such an install for one it could not tell and updated nothing.
