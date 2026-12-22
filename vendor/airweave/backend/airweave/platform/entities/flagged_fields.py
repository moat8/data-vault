"""Populate common entity attributes from fields with the corresponding flags."""

from __future__ import annotations

from typing import Any

from airweave.core.shared_models import AirweaveFieldFlag
from airweave.platform.entities._base import BaseEntity


def _get_flagged_field_value(entity: BaseEntity, flag_name: Any) -> Any:
    """Extract the value of the field marked with the given flag, if any."""
    flag_key = flag_name.value if hasattr(flag_name, "value") else flag_name

    for field_name, field_info in entity.__class__.model_fields.items():
        json_extra = field_info.json_schema_extra
        if json_extra and isinstance(json_extra, dict) and json_extra.get(flag_key):
            return getattr(entity, field_name, None)

    return None


def populate_base_entity_fields_from_flags(entity: BaseEntity) -> None:
    """Populate ``entity_id``/``name``/``created_at``/``updated_at`` from flagged fields.

    Mutates ``entity`` in place. Only fills a field that is currently falsy,
    so a constructor that already set the field wins — this is a fallback,
    not an override.
    """
    if not entity.entity_id:
        value = _get_flagged_field_value(entity, AirweaveFieldFlag.IS_ENTITY_ID)
        if value:
            entity.entity_id = str(value)

    if not entity.name:
        value = _get_flagged_field_value(entity, AirweaveFieldFlag.IS_NAME)
        if value:
            entity.name = str(value)

    if not entity.created_at:
        value = _get_flagged_field_value(entity, AirweaveFieldFlag.IS_CREATED_AT)
        if value is not None:
            entity.created_at = value

    if not entity.updated_at:
        value = _get_flagged_field_value(entity, AirweaveFieldFlag.IS_UPDATED_AT)
        if value is not None:
            entity.updated_at = value
