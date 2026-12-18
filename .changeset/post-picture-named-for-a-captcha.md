---
"xrio-ai": patch
---

A page fetched in a browser Mode is no longer refused as a CAPTCHA because a picture in it is named after a post about one. Sites often name a post's picture after its title, so a forum page whose post asks about a CAPTCHA could show a picture whose address holds the word, drawn large among its posts. Xrio read such a picture as a CAPTCHA laid over the page, and the Fetch failed as blocked with the verdict `captcha` after trying again in new Sessions. Now an element named for a CAPTCHA only by its address counts as one drawn over the page when it is a frame, or a picture with a text field beside it in the same parent, as a picture of letters to type comes. A CAPTCHA named by its id, class or name, and one served in place of the page, are read as before.
