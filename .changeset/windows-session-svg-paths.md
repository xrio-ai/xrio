---
"xrio-ai": patch
---

In a Session that presents Windows on Linux, an SVG path's `getTotalLength()` and `getPointAtLength()` now compute their lengths and angles with Xrio Browser's Windows math functions, so a page reads what Chrome on Windows gives, to the last bit, for each function whose Windows results Xrio Browser computes. Before, they computed with the host system's library, which differs from Windows' in the last bit for some inputs. Sessions that present Linux, and Xrio Browser on Windows, compute as before.
