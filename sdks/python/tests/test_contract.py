# SPDX-License-Identifier: MIT
"""The client's models against the OpenAPI document the Engine serves, so that the two cannot drift apart.

Each request and result is compared as a shape, which both JSON Schemas
reduce to: an object's fields, each with whether it is required and its own
shape; an array's items; a union's members; a literal's values; a
primitive's type; and whether ``null`` is taken. What the Engine checks of a
value on its own, such as a bound or a pattern, is left out.

Two readings differ by side. A field the client always writes, as an
action's ``type``, which pydantic gives as a default, counts as required on
the client's side; a document's ``default`` is the Engine's, for a field
left out, and makes nothing required. And ``null`` counts by direction: the
client may send it only where the Engine takes it, and must read it
wherever the Engine may write it. A part of a request, every model a request
holds, leaves a field it is not given out rather than sending ``null``, so
its fields send no ``null``.

The client reads openly where the contract can grow by a value, so that a
newer Engine's answer still reads: a result's literal that also takes any
text is compared by its known values all the same, and may not be sent; and
``UnknownEvent`` and ``UnknownPage``, which take an event of a kind and a
page of a status the client does not know, are the reader's own and match
none of the Engine's.

So a field added to the contract, or one whose name, type, values or
``null`` change, fails a test here until the client has it.
"""

import copy
from collections.abc import Iterator
from http import HTTPStatus
from typing import Any, cast, get_args

import httpx
import pytest
from conftest import Engine
from pydantic import TypeAdapter

from xrio import BatchEvent, ErrorReport, ErrorType, error_from
from xrio._client import _MAX_PAGE_MS, FAILED_EVENT, LAST_EVENT_ID
from xrio._models import (
    BatchEventResponse,
    BatchPartResponse,
    BatchRequest,
    BatchResponse,
    ErrorBody,
    FetchRequest,
    FetchResponse,
    FetchUrlsRequest,
    FetchUrlsResponse,
    HealthResponse,
    UnknownEvent,
)

Schema = dict[str, Any]
Shape = dict[str, Any]

# Each operation the client sends, as the document names it, with what the client knows of it: each parameter it
# sends, where, its name, whether the operation requires it and its shape, as a job's id and the last event's
# sequence, sent as text; and the statuses of the answers it reads that are no error.
TEXT = {"kind": "string"}
OPERATIONS = {
    ("get", "/v1/health"): ({}, {"200"}),
    ("post", "/v1/fetch"): ({}, {"200"}),
    ("post", "/v1/batch"): ({}, {"202"}),
    ("get", "/v1/jobs/{id}"): ({("path", "id"): (True, TEXT)}, {"200"}),
    ("delete", "/v1/jobs/{id}"): ({("path", "id"): (True, TEXT)}, {"200"}),
    ("get", "/v1/jobs/{id}/pages"): ({("path", "id"): (True, TEXT), ("query", "cursor"): (False, TEXT)}, {"200"}),
    ("get", "/v1/jobs/{id}/events"): (
        {("path", "id"): (True, TEXT), ("header", LAST_EVENT_ID): (False, TEXT)},
        {"200"},
    ),
}


@pytest.fixture(scope="module")
def document(engine: Engine) -> Schema:
    # Directly, as the clients reach an Engine on this machine: no proxy from the environment is sent the key.
    response = httpx.get(
        f"{engine.url}/openapi.json", headers={"authorization": f"Bearer {engine.key}"}, trust_env=False
    )
    response.raise_for_status()
    return cast("Schema", response.json())


def shape(schema: Schema, definitions: Schema, *, client: bool, request: bool = False, part: bool = False) -> Shape:  # noqa: C901, PLR0911, PLR0912 (one case for each kind of schema)
    """``schema``'s shape, its references read in ``definitions``, as the client's side or the Engine's reads it."""
    name = None
    while "$ref" in schema:
        name = schema["$ref"].rsplit("/", 1)[-1]
        schema = definitions[name]
    # In a request, a model reached through a reference is one of its parts, and so is all it holds.
    part = part or (request and name is not None)
    # The reader's own fallback for what a newer Engine may add, in a result alone: in a request it would be sent.
    if client and not request and schema.get("title", name) in {"UnknownEvent", "UnknownPage"}:
        return {"kind": "fallback"}
    members = schema.get("anyOf", schema.get("oneOf"))
    if members is not None:
        shapes = [shape(member, definitions, client=client, request=request, part=part) for member in members]
        taken = [each for each in shapes if each["kind"] != "null"]
        flat = [member for each in taken for member in (each["members"] if each["kind"] == "union" else [each])]
        nullable = len(taken) < len(shapes) or any(each.get("nullable") for each in flat)
        flat = [{**each, "nullable": False} for each in flat]
        kinds = sorted(each["kind"] for each in flat)
        if kinds == ["literal", "string"]:
            # A literal open to any text: read by its known values, and any other the wire has.
            (known,) = (each for each in flat if each["kind"] == "literal")
            flat = [{**known, "open": True}]
        whole = flat[0] if len(flat) == 1 else {"kind": "union", "members": flat}
        return {**whole, "nullable": nullable}
    if "const" in schema:
        return {"kind": "literal", "values": {schema["const"]}}
    if "enum" in schema:
        return {"kind": "literal", "values": set(schema["enum"])}
    if "contentSchema" in schema:
        return {"kind": "json", "content": shape(schema["contentSchema"], definitions, client=client)}
    kind = schema.get("type")
    if kind == "object":
        required = set(schema.get("required", []))
        fields: dict[str, Shape] = {}
        for field_name, field in schema.get("properties", {}).items():
            # A field the operation refuses, as a Batch's ``screenshot``.
            if field.get("not") == {}:
                continue
            field_shape = shape(field, definitions, client=client, request=request, part=part)
            if client and part:
                # A part of a request, every model it holds, leaves a field it is not given out, sending no null.
                field_shape["nullable"] = False
            written = client and field.get("default") is not None
            fields[field_name] = {"required": field_name in required or written, "shape": field_shape}
        found: Shape = {"kind": "object", "fields": fields}
        # A map's values, when its schema gives them: free text as any value, as a document gives `details`, is no
        # shape of its own, so that only a map whose values are described is compared by them.
        map_values = schema.get("additionalProperties")
        if isinstance(map_values, dict) and map_values:
            found["values"] = shape(map_values, definitions, client=client, request=request, part=part)
        return found
    if kind == "array":
        items = schema.get("items") or schema.get("prefixItems", [{}])[0]
        return {"kind": "array", "items": shape(items, definitions, client=client, request=request, part=part)}
    return {"kind": kind or "any"}


def differences(ours: Shape, theirs: Shape, *, sending: bool, at: str = "") -> list[str]:  # noqa: C901, PLR0912 (a case for each kind of shape)
    """How the client's shape ``ours`` differs from the Engine's ``theirs``, each with where; none when they agree."""
    found: list[str] = []
    if sending and ours.get("nullable") and not theirs.get("nullable"):
        found.append(f"{at or '.'}: the client may send null, which the Engine does not take")
    if not sending and theirs.get("nullable") and not ours.get("nullable"):
        found.append(f"{at or '.'}: the Engine may write null, which the client does not read")
    if ours["kind"] != theirs["kind"]:
        return [*found, f"{at or '.'}: the client has {ours['kind']}, the Engine {theirs['kind']}"]
    if ours["kind"] == "literal":
        if ours["values"] != theirs["values"]:
            found.append(f"{at}: the client has {sorted(ours['values'])}, the Engine {sorted(theirs['values'])}")
        if sending and ours.get("open"):
            found.append(f"{at}: the client may send any text, where the Engine takes {sorted(theirs['values'])}")
        # A value the Engine has opened to any text, which a client that is closed there would refuse, or not send.
        if theirs.get("open") and not ours.get("open"):
            found.append(f"{at}: the Engine takes or writes any text, where the client has {sorted(ours['values'])}")
    elif ours["kind"] == "array":
        found += differences(ours["items"], theirs["items"], sending=sending, at=f"{at}[]")
    elif ours["kind"] == "json":
        found += differences(ours["content"], theirs["content"], sending=sending, at=at)
    elif ours["kind"] == "object":
        for name in sorted(ours["fields"].keys() ^ theirs["fields"].keys()):
            side = "client" if name in ours["fields"] else "Engine"
            found.append(f"{at}.{name}: only the {side} has it")
        for name in sorted(ours["fields"].keys() & theirs["fields"].keys()):
            mine, its = ours["fields"][name], theirs["fields"][name]
            if mine["required"] != its["required"]:
                found.append(f"{at}.{name}: required by the {'client' if mine['required'] else 'Engine'} alone")
            found += differences(mine["shape"], its["shape"], sending=sending, at=f"{at}.{name}")
        if "values" in ours or "values" in theirs:
            any_value: Shape = {"kind": "any"}
            found += differences(
                ours.get("values", any_value), theirs.get("values", any_value), sending=sending, at=f"{at}{{}}"
            )
    elif ours["kind"] == "union":
        # The reader's fallback for what the Engine may add matches none of the Engine's members.
        mine = {**ours, "members": [member for member in ours["members"] if member["kind"] != "fallback"]}
        unmatched = [
            (side, member)
            for side, members, others in [("client", mine, theirs), ("Engine", theirs, mine)]
            for member in members["members"]
            if not any(
                not differences(*((member, other) if side == "client" else (other, member)), sending=sending)
                for other in others["members"]
            )
        ]
        found += [f"{at or '.'}: a member only the {side} has: {member}" for side, member in unmatched]
    return found


def test_a_fallback_is_the_readers_own_in_a_result_alone() -> None:
    # In a request, an UnknownEvent is a member the Engine does not take, and fails the comparison.
    schema = TypeAdapter(UnknownEvent).json_schema(by_alias=True, mode="validation")
    assert shape(schema, {}, client=True)["kind"] == "fallback"
    assert shape(schema, {}, client=True, request=True)["kind"] == "object"


def test_a_value_the_engine_opens_to_any_text_fails_a_client_that_is_closed_there() -> None:
    closed = {"kind": "literal", "values": {"ok"}}
    opened = {"kind": "literal", "values": {"ok"}, "open": True}
    for sending in [True, False]:
        assert differences(closed, opened, sending=sending) != []
        assert differences(closed, closed, sending=sending) == []
    assert differences(opened, closed, sending=False) == []
    assert differences(opened, closed, sending=True) != []


def sdk(model: type[Any], *, request: bool = False) -> Shape:
    """The shape of what the client reads, or with ``request`` sends, as ``model``."""
    schema = TypeAdapter(model).json_schema(by_alias=True, mode="validation")
    return shape(schema, schema.get("$defs", {}), client=True, request=request)


def engine_shape(schema: Schema, document: Schema) -> Shape:
    return shape(schema, document["components"]["schemas"], client=False)


def content(response_or_body: Schema, media_type: str = "application/json") -> Schema:
    return cast("Schema", response_or_body["content"][media_type]["schema"])


def resolved(schema: Schema, document: Schema) -> Schema:
    while "$ref" in schema:
        schema = document["components"]["schemas"][schema["$ref"].rsplit("/", 1)[-1]]
    return schema


def alternatives(schema: Schema, document: Schema) -> Iterator[Schema]:
    """Each member of ``schema`` when it is a union, or ``schema`` alone, its references read."""
    for member in schema.get("anyOf", [schema]):
        yield resolved(member, document)


def test_the_client_sends_each_operation_the_engine_serves_and_reads_each_success_it_answers(
    document: Schema,
) -> None:
    served = {
        (method, path): (
            {
                (parameter["in"], parameter["name"]): (
                    parameter.get("required", False),
                    engine_shape(parameter["schema"], document),
                )
                for parameter in operation.get("parameters", [])
            },
            {status for status in operation["responses"] if int(status) < HTTPStatus.BAD_REQUEST},
        )
        for path, item in document["paths"].items()
        for method, operation in item.items()
        if path != "/openapi.json"
    }
    assert served == OPERATIONS


def test_a_fetch_of_one_url_or_several_is_sent_as_the_engine_takes_it(document: Schema) -> None:
    taken = content(document["paths"]["/v1/fetch"]["post"]["requestBody"])
    one, several = alternatives(taken, document)
    assert differences(sdk(FetchRequest, request=True), engine_shape(one, document), sending=True) == []
    assert differences(sdk(FetchUrlsRequest, request=True), engine_shape(several, document), sending=True) == []


def test_a_batch_is_sent_as_the_engine_takes_it(document: Schema) -> None:
    taken = content(document["paths"]["/v1/batch"]["post"]["requestBody"])
    assert differences(sdk(BatchRequest, request=True), engine_shape(taken, document), sending=True) == []


def test_a_fetch_of_one_url_or_several_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/fetch"]["post"]["responses"]["200"])
    one, several = alternatives(answered, document)
    assert differences(sdk(FetchResponse), engine_shape(one, document), sending=False) == []
    assert differences(sdk(FetchUrlsResponse), engine_shape(several, document), sending=False) == []


@pytest.mark.parametrize(
    ("method", "path", "status"),
    [("post", "/v1/batch", "202"), ("get", "/v1/jobs/{id}", "200"), ("delete", "/v1/jobs/{id}", "200")],
)
def test_a_batch_is_read_as_the_engine_answers_it(document: Schema, method: str, path: str, status: str) -> None:
    answered = content(document["paths"][path][method]["responses"][status])
    assert differences(sdk(BatchResponse), engine_shape(answered, document), sending=False) == []


def test_a_part_of_a_batchs_pages_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/jobs/{id}/pages"]["get"]["responses"]["200"])
    assert differences(sdk(BatchPartResponse), engine_shape(answered, document), sending=False) == []


def test_the_health_is_read_as_the_engine_answers_it(document: Schema) -> None:
    answered = content(document["paths"]["/v1/health"]["get"]["responses"]["200"])
    assert differences(sdk(HealthResponse), engine_shape(answered, document), sending=False) == []


def test_a_batchs_events_are_read_as_the_engine_writes_them(document: Schema) -> None:
    written = content(document["paths"]["/v1/jobs/{id}/events"]["get"]["responses"]["200"], "text/event-stream")
    step, failure = alternatives(written, document)
    # The envelope the client reads: a step's id, name and data, and the failure's name and data, nothing else.
    assert (set(step["properties"]), set(step["required"])) == ({"id", "event", "data"}, {"id", "event", "data"})
    assert (set(failure["properties"]), set(failure["required"])) == ({"event", "data"}, {"event", "data"})
    assert failure["properties"]["event"]["enum"] == [FAILED_EVENT]
    # A step's id is the text the client sends back as the last event's id.
    assert engine_shape(step["properties"]["id"], document) == TEXT
    assert (
        differences(
            {"kind": "json", "content": sdk(BatchEventResponse)},
            engine_shape(step["properties"]["data"], document),
            sending=False,
        )
        == []
    )
    assert (
        differences(
            {"kind": "json", "content": sdk(ErrorBody)},
            engine_shape(failure["properties"]["data"], document),
            sending=False,
        )
        == []
    )
    # Each step is named by its type.
    (kinds, _) = get_args(BatchEvent)
    known = [get_args(kind)[0] for kind in get_args(kinds) if get_args(kind)[0] is not UnknownEvent]
    names = {get_args(kind.model_fields["type"].annotation)[0] for kind in known}
    assert engine_shape(step["properties"]["event"], document)["values"] == names


def test_each_type_of_error_has_a_class_of_its_own() -> None:
    # Its class's own kind, not the error's type, which a general EngineError takes from the wire for any type.
    for error_type in get_args(ErrorType):
        error = error_from(ErrorReport(type=error_type, message="m", retryable=False))
        assert type(error).kind == error_type


def test_each_error_is_read_as_the_engine_answers_it(document: Schema) -> None:
    error_types = set(get_args(ErrorType))
    answered: set[str] = set()
    for item in document["paths"].values():
        for operation in item.values():
            for status, response in operation["responses"].items():
                if int(status) < HTTPStatus.BAD_REQUEST:
                    continue
                for body in alternatives(content(response), document):
                    (error_type,) = body["properties"]["error"]["properties"]["type"]["enum"]
                    answered.add(error_type)
                    # The client reads every type with one model, and a meta beside those that carry one.
                    widened = copy.deepcopy(body)
                    widened["properties"]["error"]["properties"]["type"]["enum"] = sorted(error_types)
                    expected = sdk(ErrorBody)
                    if "meta" not in body["properties"]:
                        del expected["fields"]["meta"]
                    assert differences(expected, engine_shape(widened, document), sending=False) == [], error_type
    assert answered <= error_types


def test_the_client_waits_for_a_fetch_as_long_as_the_engine_may_take(document: Schema) -> None:
    # The client's own wait for a Fetch is held to the longest time the contract gives its pages.
    taken = resolved(content(document["paths"]["/v1/fetch"]["post"]["requestBody"])["anyOf"][0], document)
    (bounded,) = (
        each for each in alternatives(taken["properties"]["timeoutMs"], document) if each.get("type") == "integer"
    )
    assert bounded["maximum"] == _MAX_PAGE_MS
