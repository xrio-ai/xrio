---
"xrio-ai": patch
---

A page that the site redirects to its sign-in page, on its own host or another, is now judged `blocked`, so that the Retry Rules try a new Session, where it used to be returned as the page asked for. That holds for an HTML page the site led on to before any action of the request's, at a place other than the one asked for, that has a form or a password field, and whose title names signing in, as "Example: Log In or Sign Up" or "登录", or whose address does, as `login.example.com` or `/accounts/login/`, or that shows a password field and little else. A page the site only moves to its secure or canonical address, or to the same address with a query, is not judged so, nor a sign-in page asked for and led on to its next step, nor a content page with a sign-in box in its header. A page for members only, whose site sends every visitor to sign in, is now `blocked` too.
