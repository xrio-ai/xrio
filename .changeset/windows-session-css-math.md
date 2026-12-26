---
"xrio-ai": patch
---

In a Session that presents Windows on Linux or macOS, the CSS math functions `log()`, `exp()`, `pow()`, `hypot()`, `tan()`, `asin()`, `acos()`, `atan()` and `atan2()` now compute with Xrio Browser's Windows math functions, so a page that reads them exactly reads what Chrome on Windows gives, to the last bit, for each function whose Windows results Xrio Browser computes. Before, they computed with the host system's library, which differs from Windows' in the last bit for some inputs. Sessions that present Linux, and Xrio Browser on Windows, compute as before.
