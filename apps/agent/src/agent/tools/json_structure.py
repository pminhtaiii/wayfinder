"""Enforce upstream JSON depth and node budgets before decoding."""

import re

MAX_UPSTREAM_JSON_DEPTH = 5
MAX_UPSTREAM_JSON_NODES = 5_000

_JSON_NUMBER = re.compile(r"-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")


def _scan_json_string(source: str, index: int) -> int | None:
    if source[index] != '"':
        return None
    index += 1
    while index < len(source):
        character = source[index]
        if character == '"':
            return index + 1
        if ord(character) < 0x20:
            return None
        if character == "\\":
            index += 1
            if index >= len(source):
                return None
            escape = source[index]
            if escape == "u":
                if index + 4 >= len(source) or any(
                    digit not in "0123456789abcdefABCDEF" for digit in source[index + 1 : index + 5]
                ):
                    return None
                index += 4
            elif escape not in '"\\/bfnrt':
                return None
        index += 1
    return None


def raw_json_structure_is_within_limits(
    body: bytes,
    max_depth: int = MAX_UPSTREAM_JSON_DEPTH,
    max_nodes: int = MAX_UPSTREAM_JSON_NODES,
) -> bool:
    """Parse JSON delimiters iteratively before the recursive decoder sees the body."""
    try:
        source = body.decode("utf-8")
    except UnicodeDecodeError:
        return False

    stack: list[dict[str, str]] = []
    node_count = 0
    root_seen = False
    index = 0

    def begin_value() -> bool:
        nonlocal root_seen, node_count
        if not stack:
            if root_seen:
                return False
            root_seen = True
            return True
        frame = stack[-1]
        if frame["kind"] == "object" and frame["state"] == "value":
            frame["state"] = "separator"
            return True
        if frame["kind"] == "array" and frame["state"] in {"value_or_end", "value"}:
            node_count += 1
            if node_count > max_nodes:
                return False
            frame["state"] = "separator"
            return True
        return False

    while index < len(source):
        if source[index] in " \t\r\n":
            index += 1
            continue
        character = source[index]
        if stack and stack[-1]["kind"] == "object":
            frame = stack[-1]
            if frame["state"] in {"key_or_end", "key"}:
                if character == "}" and frame["state"] == "key_or_end":
                    stack.pop()
                    index += 1
                    continue
                string_end = _scan_json_string(source, index)
                if string_end is None:
                    return False
                node_count += 1
                if node_count > max_nodes:
                    return False
                frame["state"] = "colon"
                index = string_end
                continue
            if frame["state"] == "colon":
                if character != ":":
                    return False
                frame["state"] = "value"
                index += 1
                continue
            if frame["state"] == "separator":
                if character == "}":
                    stack.pop()
                    index += 1
                    continue
                if character != ",":
                    return False
                frame["state"] = "key"
                index += 1
                continue
        elif stack and stack[-1]["kind"] == "array":
            frame = stack[-1]
            if frame["state"] == "value_or_end" and character == "]":
                stack.pop()
                index += 1
                continue
            if frame["state"] == "separator":
                if character == "]":
                    stack.pop()
                    index += 1
                    continue
                if character != ",":
                    return False
                frame["state"] = "value"
                index += 1
                continue
        if character in "}]":
            return False
        if not begin_value():
            return False
        if character == "{":
            if len(stack) + 1 > max_depth:
                return False
            stack.append({"kind": "object", "state": "key_or_end"})
            index += 1
            continue
        if character == "[":
            if len(stack) + 1 > max_depth:
                return False
            stack.append({"kind": "array", "state": "value_or_end"})
            index += 1
            continue
        if character == '"':
            string_end = _scan_json_string(source, index)
            if string_end is None:
                return False
            index = string_end
            continue
        if source.startswith(("true", "false", "null"), index):
            index += (
                4 if source.startswith("true", index) or source.startswith("null", index) else 5
            )
            continue
        number = _JSON_NUMBER.match(source, index)
        if number is None:
            return False
        index = number.end()

    return root_seen and not stack
