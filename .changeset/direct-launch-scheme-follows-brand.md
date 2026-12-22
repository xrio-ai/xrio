---
"xrio-ai": patch
---

In a Session that presents a Persona, a page now meets `google-chrome:` and `chromium:` addresses as a page in Chrome does: a `google-chrome:` address is refused before any event fires and `window.open` returns `null` for it, and a `chromium:` address goes on as any address of a scheme the browser does not load itself. Before, such a page met the two the other way round, as a page in Chromium does. One reading still differs on Linux: Chrome there shows a prompt for a `chromium:` address it hands on, which takes the page's focus, and Xrio Browser shows none, so where no new tab or window opens for the address, the page keeps its focus. The regular profile, and a Session without a Persona, whose brand lists are Chromium's own, keep Chromium's behavior.
