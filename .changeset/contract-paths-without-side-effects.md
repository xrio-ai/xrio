---
"xrio-contract": patch
---

The contract declares `"sideEffects": false`, which holds for each of its modules, so that a bundler leaves out the modules a program does not use. Its rules for paths, `separatorOf`, `isFullyQualifiedOn` and `joinedAsWrittenOn`, are in a module that imports nothing, still exported from the main entry.
