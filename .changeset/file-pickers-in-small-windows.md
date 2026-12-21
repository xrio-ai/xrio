---
"xrio-ai": patch
---

A page's file picker, `<input type=file>`'s and `showOpenFilePicker`'s and its siblings', now opens in a window smaller than 400 by 300 pixels, as in Chrome, whose stable configuration turns that minimum off for every Windows, macOS and Linux user. Before, the browser refused the picker there and wrote a console warning.
