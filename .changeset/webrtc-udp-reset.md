---
"xrio-ai": patch
---

Xrio Browser no longer stops loading every Session's pages after a proxy resets the connection that carries one page's WebRTC UDP, as the Relay resets one it refuses. The browser reported that reset as one datagram's error, so WebRTC read the socket again at once, forever, on the thread that loads every Session's pages. The socket now reports the connection's end as closed, and WebRTC stops reading it.
