---
"xrio-ai": minor
---

`xrio update` updates `xrio`, with the Engine it bundles, and then the build of Xrio Browser the new release pins, in one step, where it took `xrio stop`, `npm install --global xrio-ai@<version>` and `xrio browser install` before.

- **What it reads:** the npm registry, only as it runs: the manifest of `xrio-ai`'s newest release, and, where that release is newer, its package, used only once its SHA-512 is the one the registry gives, for the build of Xrio Browser it pins. npm installs that same package.
- **How it updates:** it stops the Engine on the state directory as `xrio stop` does, and says so, and updates nothing where it cannot. It installs the release with npm the way `xrio` was installed: into the install script's npm prefix, on the Node `xrio` runs on, or into npm's global prefix. Then it runs the new release's `xrio browser install`, with the settings' flags it was given, and writes again each skill file `xrio skill install` wrote that no one has changed since, this user's and the working directory's project's.
- **When it changes nothing:** for a newest release whose Node range leaves out the Node it runs on, unless `XRIO_SKIP_NODE_CHECK` is true; for `xrio` run through npx, where it names the npx command for the new release; for an install it cannot tell, by pnpm or from a checkout; and where npm would write in a folder this user may not, its prefix's or its cache's. It writes the commands to run and exits with 1. It never runs `sudo`.
- **Flags:** `--check` says what is newer and the build it pins, and changes nothing; `--json` writes what it found and did in the envelope; `--browser-only` runs this release's `xrio browser install` alone, reading nothing from the registry.
