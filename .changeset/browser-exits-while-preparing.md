---
"xrio-ai": patch
---

A request is now tried again on a new browser when its browser exits while its Session is being prepared, before its page is asked for, as a browser that exits soon after its launch does. The retry stays within the request's attempts and its time limit, and the Engine's log says so. Before, the request failed with `Internal`, "The browser: The browser closed the connection", though the next request loaded its page on a new browser. If the new browser also exits before the page is asked for, or cannot be started, the request fails at once with `Internal`, saying the browser could not be kept running, and for one that could not be started, why. A request that an earlier attempt had already settled on the site's refusal ends at once with that refusal, `Blocked`, instead, as it does after any other failure. A browser that cannot be started on a request's first attempt fails the request as before, with why it could not start.
