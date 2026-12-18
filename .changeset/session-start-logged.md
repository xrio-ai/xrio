---
"xrio-ai": patch
---

The Engine's log now says, at the `info` level, when a Session starts, with the country of its Exit IP, or `unknown` when neither the location database nor the IP echo endpoint gives one, the operating system it presents, and the library device its Persona was drawn from, or `the machine` when it presents the machine it runs on. So the log alone can tell whether a site's answer goes with where a Session leaves from or with the device it presents. The line holds neither the Session's id, which is the session in a proxy's user name, nor its Exit IP.
