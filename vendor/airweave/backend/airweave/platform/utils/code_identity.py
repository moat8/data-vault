"""Stable repository/path identities; immutable revisions remain content metadata."""
import base64
import re


def code_identity(repository_id: str, path: str) -> str:
    if not repository_id or not path or any(ord(c) < 32 or ord(c) == 127 for c in repository_id + path):
        raise ValueError("invalid repository/path identity")
    if any(part in ("", ".", "..") for part in path.split("/")) or "\\" in path:
        raise ValueError("invalid provider-relative path")
    parts = [base64.urlsafe_b64encode(value.encode("utf-8")).decode("ascii").rstrip("=") for value in (repository_id, path)]
    identity = "code:v1." + ".".join(parts)
    if len(identity.encode("utf-8")) > 2048:
        raise ValueError("repository/path identity exceeds 2048 bytes")
    return identity


def immutable_revision(value: str) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9a-fA-F]{40,64}", value):
        raise ValueError("provider returned no immutable revision")
    return value
