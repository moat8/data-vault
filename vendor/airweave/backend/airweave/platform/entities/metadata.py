"""Build an entity’s metadata section for textual output."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Dict, Optional

from airweave.core.shared_models import AirweaveFieldFlag
from airweave.platform.entities._base import BaseEntity, CodeFileEntity


class TextualRepresentationBuilder:
    """Builds the metadata section of an entity's textual representation.

    The constructor keeps its original ``converter_registry`` parameter for
    compatibility with callers that pass that argument,
    but the value is never read: this class only builds the metadata
    section, never routes to a converter.
    """

    def __init__(self, converter_registry: Optional[Any] = None) -> None:
        """Accept (and ignore) a converter registry for signature compatibility."""
        del converter_registry

    def build_metadata_section(self, entity: BaseEntity, source_name: str) -> str:
        """Build the metadata section for any entity type.

        Public so a caller with no pipeline — a federated search source, or
        this fork — can build a textual representation without one.

        For ``CodeFileEntity``, returns an empty string: code is
        self-documenting, and AST chunking works better on raw code.

        Args:
            entity: Entity to build metadata for.
            source_name: Name of the source (e.g., "linear", "todoist").

        Returns:
            Markdown-formatted metadata section.
        """
        if isinstance(entity, CodeFileEntity):
            return ""

        entity_type = entity.__class__.__name__
        lines = [
            "# Metadata",
            "",
            f"**Source**: {source_name}",
            f"**Type**: {entity_type}",
            f"**Name**: {entity.name}",
        ]

        if entity.breadcrumbs and len(entity.breadcrumbs) > 0:
            path_str = self._format_breadcrumb_path(entity.breadcrumbs)
            lines.append(f"**Path**: {path_str}")

        embeddable_fields = self._extract_embeddable_fields(entity)
        if embeddable_fields:
            lines.append("")
            lines.append(self._format_embeddable_fields_as_markdown(embeddable_fields))

        return "\n".join(lines)

    def _format_breadcrumb_path(self, breadcrumbs: list) -> str:
        """Format a breadcrumb path like "Type: Name -> Type: Name"."""
        path_parts = []
        for bc in breadcrumbs:
            clean_type = self._clean_entity_type_name(bc.entity_type)
            path_parts.append(f"{clean_type}: {bc.name}")
        return " → ".join(path_parts)

    def _clean_entity_type_name(self, entity_type: str) -> str:
        """Clean an entity type name for display (drop "Entity" suffix and source prefix)."""
        clean_type = entity_type

        if clean_type.endswith("Entity"):
            clean_type = clean_type[:-6]

        for i in range(1, len(clean_type)):
            if clean_type[i].isupper():
                clean_type = clean_type[i:]
                break

        return clean_type

    def _extract_embeddable_fields(self, entity: BaseEntity) -> Dict[str, Any]:
        """Extract fields marked ``embeddable=True``."""
        fields = {}
        flag_key = (
            AirweaveFieldFlag.EMBEDDABLE.value
            if hasattr(AirweaveFieldFlag.EMBEDDABLE, "value")
            else AirweaveFieldFlag.EMBEDDABLE
        )

        for field_name, field_info in entity.__class__.model_fields.items():
            json_extra = field_info.json_schema_extra
            if json_extra and isinstance(json_extra, dict) and json_extra.get(flag_key):
                value = getattr(entity, field_name, None)
                if value is not None:
                    fields[field_name] = value

        return fields

    def _format_embeddable_fields_as_markdown(self, fields: Dict[str, Any]) -> str:
        """Convert an embeddable-fields dict to markdown."""
        lines = []
        for field_name, value in fields.items():
            label = field_name.replace("_", " ").title()
            formatted_value = self._format_value(value)
            lines.append(f"**{label}**: {formatted_value}")
        return "\n".join(lines)

    def _format_value(self, value: Any) -> str:
        """Format a value for markdown, without truncation."""
        if isinstance(value, datetime):
            return value.isoformat()
        return str(value)
