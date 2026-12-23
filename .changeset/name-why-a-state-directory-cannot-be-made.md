---
"xrio-ai": patch
---

When the system refuses to make the state directory, the browser directory or the location database's folder, or a folder above one of them, the error now names the folder it could not make and says why in words, with the system's code, as in "its file system can only be read (EROFS)". This holds on every supported Node version. Before, the error gave only a short tag for the failure and the path asked for, such as `PermissionDenied: FileSystem.makeDirectory (...)`. On a read-only file system the tag also depended on the Node version, and neither said what was wrong: Node 26.13 and earlier gave `NotFound`, and Node 26.15 gave `Unknown`. A container with a read-only root file system and no writable state directory is the usual case. A path that ends in a link to nothing is now refused as such, naming where the link leads, where before it also read `NotFound`. Codes with no words of their own keep the short tag.
