---
"xrio-ai": patch
---

A blank page whose only words are its title is now judged `empty`, so that the Retry Rules wait for its content, where it could be returned as `ok` with no Markdown. A page's script can put an element, such as a hidden frame, into its head before its title: a browser keeps it there, but the page's HTML, parsed again, ends the head at that element and puts the title in the body, where the Verdict counted its words. The Verdict now never counts the words of a page's own title, which Markdown and text leave out, nor a drawing's name or description, which a browser does not draw. It still counts the titles a feed's entries and other elements of an XML page hold, which a browser shows, and the text of a drawing's definitions.
