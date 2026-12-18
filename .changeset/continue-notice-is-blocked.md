---
"xrio-ai": patch
---

A page that a site redirects to a short notice asking the visitor to click a button to continue, such as "To continue, please click the button below" or "Continue shopping", is now judged `blocked`, so that the Retry Rules try a new Session, where it used to be returned as the page asked for, with the site's menus and footer as its content. Xrio does not click the button. That holds for an HTML page the site led on to before any input of the request's actions, at a place other than the one asked for, whose main content shows fewer than 300 characters and asks to click, tap or press a button to continue, in English or a common translation, such as "Klicken Sie auf Weiter" or "点击继续", however many links its menus and footer hold. A page the site only moves to its secure or canonical address, or to the same address with a query, is not judged so, nor a short page with a "Continue reading" link, nor a checkout step whose content runs past 300 characters.
