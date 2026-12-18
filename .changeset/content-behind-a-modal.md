---
"xrio-ai": patch
---

Markdown and text now keep a page's content when a modal dialog, such as a sign-up or consent prompt, is shown over it. A page that opens a modal dialog often marks everything behind it `aria-hidden="true"`, to keep screen readers on the dialog, though the page still shows behind it. Xrio read that text as unseen, so a Fetch of such a page, such as a profile under a sign-up prompt, could return only its menu. Now, while a dialog with `aria-modal="true"` is shown, what the page marks `aria-hidden="true"` outside it counts as seen, both for the main content and for telling whether the main content is only a sliver of the page. Text marked `aria-hidden="true"` inside that, such as an icon's label, and on a page with no such dialog, is still left out.
