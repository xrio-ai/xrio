---
"xrio-ai": patch
---

A Fetch now reads three kinds of page it used to return as a success. A site may redirect a page to a check whose address names a check for bots, such as `?captcha_type=…`, and show next to nothing there until the check draws itself. That page is now judged `captcha`, or `challenge` when the address names no CAPTCHA, so the Retry Rules wait and try again instead of returning an empty page. A page refused with 401, 403, 405, 429 or 202 whose title says access was denied is now `blocked`, even when the site draws its full menus and footer around the refusal. A page whose body is only a frame is now `empty`, as a page of frames was already, since the Fetch does not read the frame's document and the text a frame holds for browsers without frames is never shown.
