---
"xrio-ai": patch
---

`xrio browser install` and `xrio browser update` say what a Linux system lacks. Where the `xz` command is missing, they stop before downloading and name the package that provides it. Where Xrio Browser cannot start for missing shared libraries, they name each one, give the `apt-get` line that installs them, and point servers to the Docker image. A failed install says it kept the build `xrio` ran only where there was one.
