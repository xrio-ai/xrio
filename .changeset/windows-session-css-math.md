---
"xrio-ai": patch
---

In a Session that presents Windows on Linux or macOS, the CSS math functions `log()`, `exp()`, `pow()`, `hypot()`, `sin()`, `cos()`, `tan()`, `asin()`, `acos()`, `atan()` and `atan2()` now give the results Chrome on Windows gives, to the last bit, where a page reads them exactly. Before, they gave the host system's results, which differ from Windows' in the last bit for some inputs. Sessions that present Linux, and Xrio Browser on Windows, compute as before.
