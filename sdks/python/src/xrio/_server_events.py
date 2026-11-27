# SPDX-License-Identifier: MIT
"""Server-sent events, read from a stream's bytes as the HTML standard reads them."""

import re
from dataclasses import dataclass

_LINE_END = re.compile(rb"\r\n|\r|\n")


@dataclass(frozen=True)
class ServerEvent:
    """One event of a stream of server-sent events."""

    event: str
    """The event's name: ``message`` when the stream names none."""
    data: str
    """Its data, its lines joined by line feeds."""
    id: str | None
    """The stream's last event id once this event came, or ``None`` when it has had none."""
    own_id: str | None = None
    """The id this event's own lines set, or ``None`` when they set none and it took the stream's."""


class ServerEventReader:
    """Reads a stream of server-sent events from its bytes, given in chunks of any size.

    Lines end at a line feed, a carriage return, or both, and at nothing else,
    so that a Unicode line separator in an event's data, which JSON leaves as
    it is, stays in it. A line is decoded as UTF-8 once it is whole, so that a
    character split between two chunks is read as one, and a byte-order mark
    that starts the stream is taken, as the standard says. Each chunk is
    searched once, however long the line it continues, so a line of tens of
    megabytes, as a page's Formats can make, costs no more than its length.
    """

    def __init__(self) -> None:
        """Makes a reader at the start of a stream."""
        self._pending = bytearray()
        self._after_carriage_return = False
        self._at_start = True
        self._name = ""
        self._data: list[str] = []
        self._last_id: str | None = None
        self._own_id: str | None = None

    def feed(self, chunk: bytes) -> list[ServerEvent]:
        """Reads the next bytes of the stream.

        Args:
            chunk: The bytes, which may end within a line.

        Returns:
            Each event the bytes completed, in order.
        """
        if not chunk:
            return []
        position = 0
        if self._after_carriage_return and chunk.startswith(b"\n"):
            # The line feed of a carriage return and line feed split between two chunks.
            position = 1
        self._after_carriage_return = False
        events: list[ServerEvent] = []
        for end in _LINE_END.finditer(chunk, position):
            self._pending += chunk[position : end.start()]
            line = self._pending.decode("utf-8", errors="replace")
            self._pending.clear()
            position = end.end()
            self._after_carriage_return = end.group() == b"\r" and position == len(chunk)
            event = self._read_line(line)
            if event is not None:
                events.append(event)
        self._pending += chunk[position:]
        return events

    def _read_line(self, line: str) -> ServerEvent | None:
        if self._at_start:
            self._at_start = False
            line = line.removeprefix("\ufeff")
        if line == "":
            return self._dispatch()
        if line.startswith(":"):
            return None
        field, _, value = line.partition(":")
        value = value.removeprefix(" ")
        if field == "event":
            self._name = value
        elif field == "data":
            self._data.append(value)
        elif field == "id" and "\0" not in value:
            self._last_id = value
            self._own_id = value
        return None

    def _dispatch(self) -> ServerEvent | None:
        name, data, own_id = self._name, self._data, self._own_id
        self._name, self._data, self._own_id = "", [], None
        if not data:
            return None
        return ServerEvent(event=name or "message", data="\n".join(data), id=self._last_id, own_id=own_id)
