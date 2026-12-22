"""Read-local stand-in: record trusted-side content intent, never download or write a file."""
from __future__ import annotations
from typing import Any
from .outcomes import NamedFailure

ADOPTED = frozenset({"box", "onedrive", "word", "powerpoint", "onenote", "sharepoint", "github", "gitlab", "bitbucket"})
MARKER = "moat8:deferred-file:v1"

class DeferredFiles:
    def __init__(self, source: str) -> None:
        from airweave.platform.entities._base import FileEntity
        if source not in ADOPTED:
            raise NamedFailure("fatal", "this Source has no reviewed deferred file declaration")
        self.source = source
        self.file_class = FileEntity
        self.pending: dict[int, tuple[Any, dict[str, Any]]] = {}

    def _record(self, entity: Any, content: dict[str, Any]) -> None:
        if not isinstance(entity, self.file_class):
            raise NamedFailure("fatal", "deferred content requires an actual FileEntity")
        name = getattr(entity, "name", None) or getattr(entity, "title", None) or getattr(entity, "filename", None)
        if not isinstance(name, str) or not name:
            # Flags are populated after the generator yields; read the actual flagged name now.
            for field, declaration in type(entity).model_fields.items():
                if (declaration.json_schema_extra or {}).get("is_name"):
                    name = getattr(entity, field, None)
                    break
        descriptor: dict[str, Any] = {"version": 1, "name": name, "content": content}
        mime = getattr(entity, "mime_type", None)
        if mime:
            descriptor["mime"] = mime
        size = getattr(entity, "size", None)
        # Legacy FileEntity constructors default absent size to zero; keep that hint unknown.
        if self.source != "onenote" and isinstance(size, int) and size > 0:
            descriptor["declaredSize"] = size
        self.pending[id(entity)] = (entity, descriptor)
        entity.local_path = MARKER

    async def download_from_url(self, *, entity: Any, client: Any = None, auth: Any = None, logger: Any = None, **kwargs: Any) -> None:
        if kwargs:
            raise NamedFailure("fatal", "unknown deferred download options")
        self._record(entity, {"kind": "providerRequest", "url": entity.url})

    async def save_bytes(self, *, entity: Any, content: bytes, filename_with_extension: str | None = None, logger: Any = None, **kwargs: Any) -> None:
        raise NamedFailure("fatal", "no adopted Source may save inline bytes")

    def take(self, entity: Any) -> dict[str, Any] | None:
        recorded = self.pending.pop(id(entity), None)
        return recorded[1] if recorded is not None and recorded[0] is entity else None

    def close(self) -> None:
        self.pending.clear()
