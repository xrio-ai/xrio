---
"xrio-ai": patch
---

A Fetch now judges a check that says in another language than English that it checks its visitor is not a robot as `challenge`, where it returned it as the page asked for, with the Verdict `ok`. Such a check is served with status 200 in place of the page, shows a line or two and leads nowhere, and before, only its English words, as "not a robot" or "checking your browser", were read. Now the same claim is read in common translations: Russian, German, French, Spanish, Portuguese, Italian, Polish, Turkish, Chinese, Japanese and Korean, as "что вы не робот", "dass Sie kein Roboter sind", "vous n'êtes pas un robot" or "我不是机器人". The Retry Rules then try again, as for any check. Each phrase names a visitor who is not a robot, so a robot vacuum's help that says no robot was found, in any of these languages, is still the site's own page, and as before, a page that leads on into its site is never read as a check for what it says.
