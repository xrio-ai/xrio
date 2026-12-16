---
"xrio-ai": patch
---

An Engine that a command starts in the background now writes its log to `engine.log` in its state directory, at the `--log-level` of the command that started it, or warnings by default. The file is made readable by its user alone by its mode, and on Windows as its folder's access list gives, which in the state directory is that user's alone; it is rotated to `engine.log.1` past 5 MB. `xrio serve --log-file <path>` writes the log to a file the same way, and `xrio status` names the file. The log names the sites the Engine fetched from, each URL by its origin alone, and stays on this machine.
