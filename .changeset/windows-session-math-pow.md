---
"xrio-ai": patch
---

In a Session that presents Windows on Linux, `Math.pow` and the `**` operator now compute with Xrio Browser's Windows `pow`, so a page reads what Chrome on Windows gives, to the last bit, once Xrio Browser computes Windows' `pow` results. Before, they computed with the host system's library, which differs from Windows' in the last bit for some inputs. Sessions that present Linux, and Xrio Browser on Windows, compute as before.
