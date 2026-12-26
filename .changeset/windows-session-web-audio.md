---
"xrio-ai": patch
---

In a Session that presents Windows on Linux, Web Audio renders, an analyser's frequency data, the dynamics compressor's reduction and audio decoded at another sample rate now compute with Xrio Browser's Windows math functions, so a page reads the samples Chrome on Windows gives, to the last bit, for each function whose Windows results Xrio Browser computes. Before, they computed with the host system's library, which differs from Windows' in the last bit for some inputs. Sessions that present Linux, and Xrio Browser on Windows, compute as before.
