# xrio-contract

## 0.3.0

No changes in this release.

## 0.2.0

### Patch Changes

- 2f1f097: The contract declares `"sideEffects": false`, which holds for each of its modules, so that a bundler leaves out the modules a program does not use. Its rules for paths, `separatorOf`, `isFullyQualifiedOn` and `joinedAsWrittenOn`, are in a module that imports nothing, still exported from the main entry.

## 0.1.1

No changes in this release.

## 0.1.0

No changes in this release.
