---
"xrio-ai": minor
---

The Engine's log now says, at the `info` level, when a Session starts, with the country of its Exit IP, or `unknown` when neither the location database nor the IP echo endpoint gives one, the operating system it presents, and the library device its Persona was drawn from, or `the machine` when it presents the machine it runs on. The line shows when the Engine is started with `--log-level info`, as by `xrio serve --log-level info`; an Engine already running keeps the level it started with. It lets Sessions be compared by where they leave from and the device they present, as when a site answers some of them with a CAPTCHA and others with the page. The line holds neither the Session's id, which is the session in a proxy's user name, nor its Exit IP.
