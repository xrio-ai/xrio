---
"xrio-ai": patch
---

An Engine that a command starts in the background now writes its log to `engine.log` in its state directory, at the `--log-level` of the command that started it, or warnings by default. The file is readable by its user alone and is rotated to `engine.log.1` past 5 MB. `xrio serve --log-file <path>` writes the log to a file the same way, and `xrio status` names the file. The log names the sites the Engine fetched from, each URL by its origin alone, and stays on this machine.
