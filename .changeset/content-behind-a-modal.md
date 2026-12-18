---
"xrio-ai": patch
---

Markdown and text now keep a page's content when a modal dialog, such as a sign-up or consent prompt, is shown over it. A page that opens a modal dialog often marks everything behind it `aria-hidden="true"`, to keep screen readers on the dialog, though the page still shows behind it. Xrio read that text as unseen, so a Fetch of such a page, such as a profile under a sign-up prompt, could return only its menu. Now, while a dialog with `aria-modal="true"` is shown, what the page hides so behind it counts as seen, when it shows more text than the rest of the page. An icon's label or a slide out of view inside shown content is still left out, and so is a page's text marked so when no such dialog is shown. Every shown modal dialog, a `<dialog>` or one with the `alertdialog` role among them, is now left out of the main content, as one with the `dialog` role already was.
