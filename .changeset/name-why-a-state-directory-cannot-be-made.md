---
"xrio-ai": patch
---

When the state directory, or a folder above it, does not exist and the system refuses to make it, the error now names the folder it could not make and says why in words, with the system's code, such as "its file system can only be read (EROFS)", on every supported Node. Before, it read only `NotFound: FileSystem.makeDirectory (...)` or `Unknown: FileSystem.makeDirectory (...)`, depending on the Node version, which told neither. A container with a read-only root file system and no writable state directory is the usual case: on Node 26.13 the refusal wrongly said a folder was not found.
