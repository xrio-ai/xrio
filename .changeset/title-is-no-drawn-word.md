---
"xrio-ai": patch
---

A blank page whose only words are its title is now judged `empty`, so that the Retry Rules wait for its content, where it could be returned as `ok` with no Markdown. A page's script can put an element, such as a hidden frame, into its head before its title: a browser keeps it there, but the page's HTML, parsed again, ends the head at that element and puts the title in the body, where the Verdict counted its words. The Verdict now counts only the words of the text a page's body draws, a drawing's definitions that a `<use>` draws elsewhere among them, and never a title, nor the name or description a drawing holds, as Markdown and text leave them out.
