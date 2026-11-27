# SPDX-License-Identifier: MIT
"""The reader of server-sent events, against streams written every way the HTML standard allows."""

import time

from hypothesis import given
from hypothesis import strategies as st

from xrio._server_events import ServerEvent, ServerEventReader


def read(chunks: list[bytes]) -> list[ServerEvent]:
    reader = ServerEventReader()
    return [event for chunk in chunks for event in reader.feed(chunk)]


def test_reads_a_named_event_with_its_id_and_data() -> None:
    assert read([b"id: 3\nevent: pageEnded\ndata: {}\n\n"]) == [
        ServerEvent(event="pageEnded", data="{}", id="3", own_id="3")
    ]


def test_joins_data_lines_with_line_feeds_and_names_an_unnamed_event_message() -> None:
    assert read([b"data: one\ndata: two\n\n"]) == [ServerEvent(event="message", data="one\ntwo", id=None)]


def test_ignores_comments_and_unknown_fields_and_dispatches_nothing_without_data() -> None:
    assert read([b": keep-alive\n\nretry: 10\nevent: x\n\nsomething: else\ndata: kept\n\n"]) == [
        ServerEvent(event="message", data="kept", id=None)
    ]


def test_takes_a_value_without_its_one_leading_space_and_a_field_without_a_colon() -> None:
    assert read([b"data:  two spaces\ndata\n\n"]) == [ServerEvent(event="message", data=" two spaces\n", id=None)]


def test_keeps_the_last_id_for_later_events_and_ignores_one_holding_a_null() -> None:
    assert read([b"id: 1\ndata: a\n\nid: 2\x00\ndata: b\n\n"]) == [
        ServerEvent(event="message", data="a", id="1", own_id="1"),
        ServerEvent(event="message", data="b", id="1"),
    ]


def test_an_event_whose_lines_set_no_id_has_no_own_id_though_a_block_before_it_set_one() -> None:
    # A block of an id alone dispatches nothing, but sets the stream's id, which the next event then takes.
    assert read([b"id: 4\n\ndata: a\n\n"]) == [ServerEvent(event="message", data="a", id="4")]


def test_keeps_a_unicode_line_separator_in_data() -> None:
    data = '{"markdown":"one\u2028two\u0085three\x1cfour"}'
    assert read([f"data: {data}\n\n".encode()]) == [ServerEvent(event="message", data=data, id=None)]


def test_reads_a_carriage_return_and_line_feed_split_between_chunks_as_one_line_end() -> None:
    assert read([b"data: a\r", b"\n\r", b"\ndata: b\r\n\r\n"]) == [
        ServerEvent(event="message", data="a", id=None),
        ServerEvent(event="message", data="b", id=None),
    ]


def test_reads_a_character_split_between_chunks_as_one() -> None:
    encoded = "data: é\n\n".encode()
    split = encoded.index(b"\xa9")
    assert read([encoded[:split], encoded[split:]]) == [ServerEvent(event="message", data="é", id=None)]


def test_takes_a_byte_order_mark_that_starts_the_stream_and_no_other() -> None:
    assert read([b"\xef\xbb", b"\xbfdata: a\n\n\xef\xbb\xbfdata: b\n\n"]) == [
        ServerEvent(event="message", data="a", id=None)
    ]


def test_reads_a_line_given_in_many_chunks_in_time_its_length_takes() -> None:
    # 32 MiB in 64 KiB chunks: searching the whole pending line on each chunk would pass over 16 GiB.
    data = b"x" * (32 * 2**20)
    stream = b"data: " + data + b"\n\n"
    chunks = [stream[start : start + 2**16] for start in range(0, len(stream), 2**16)]
    started = time.monotonic()
    (event,) = read(chunks)
    assert len(event.data) == len(data)
    assert time.monotonic() - started < 10


def test_dispatches_nothing_for_an_event_the_stream_ends_within() -> None:
    assert read([b"data: unended\n"]) == []


# Field values: any text without a line end; data may hold a Unicode line separator.
_values = st.text(alphabet=st.characters(blacklist_characters="\r\n", blacklist_categories=["Cs"]))
_names = _values.filter(lambda name: not name.startswith(" ") and ":" not in name)
_events = st.lists(
    st.tuples(_names, st.lists(_values, min_size=1, max_size=4), st.none() | _values.filter(lambda v: "\0" not in v)),
    max_size=6,
)


@given(events=_events, line_end=st.sampled_from(["\n", "\r", "\r\n"]), cuts=st.lists(st.integers(min_value=0)))
def test_reads_any_stream_as_written_whatever_its_line_ends_and_chunks(
    events: list[tuple[str, list[str], str | None]], line_end: str, cuts: list[int]
) -> None:
    written = ""
    expected: list[ServerEvent] = []
    last_id: str | None = None
    for name, lines, event_id in events:
        if event_id is not None:
            written += f"id: {event_id}{line_end}"
            last_id = event_id
        if name:
            written += f"event: {name}{line_end}"
        written += "".join(f"data: {line}{line_end}" for line in lines)
        written += f": a comment{line_end}{line_end}"
        expected.append(ServerEvent(event=name or "message", data="\n".join(lines), id=last_id, own_id=event_id))
    encoded = written.encode()
    points = sorted({cut % (len(encoded) + 1) for cut in cuts})
    chunks = [encoded[start:end] for start, end in zip([0, *points], [*points, len(encoded)], strict=True)]
    assert read(chunks) == expected
