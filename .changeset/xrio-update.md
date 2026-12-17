---
"xrio-ai": minor
---

`xrio update` updates `xrio`, with the Engine it bundles, and then the build of Xrio Browser the new release pins, in one step, where it took `xrio stop`, `npm install --global xrio-ai@<version>` and `xrio browser install` before.

- **What it reads:** the npm registry, only as it runs: the manifest of `xrio-ai`'s newest release, and, where that release is newer, its package, used only once its SHA-512 is the one the registry gives, for the build of Xrio Browser it pins.
- **How it updates:** it stops the Engine on the state directory as `xrio stop` does, and says so, and updates nothing where it cannot. It installs the release with npm the way `xrio` was installed: into the install script's npm prefix, on the Node `xrio` runs on, or with `npm install --global`. Then it runs the new release's `xrio browser install`, with the settings' flags it was given, and writes again each skill file `xrio skill install` wrote that no one has changed since.
- **When it changes nothing:** for an install it cannot tell, by pnpm, by npx or from a checkout, and where npm would need privileges this user lacks, it writes the command to run and exits with 1. It never runs `sudo`.
- **Flags:** `--check` says what is newer and the build it pins, and changes nothing; `--json` writes what it found and did in the envelope; `--browser-only` runs this release's `xrio browser install` alone, reading nothing from the registry.
