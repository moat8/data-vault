"""Run with the fork on PYTHONPATH, as for the other worker entity tests."""

import json
import os
import unittest

os.environ.update(
    FIRST_SUPERUSER="worker@invalid", FIRST_SUPERUSER_PASSWORD="none",
    ENCRYPTION_KEY="none", STATE_SECRET="placeholder-thirty-two-characters-long",
    POSTGRES_HOST="unreachable.invalid", POSTGRES_USER="none", POSTGRES_PASSWORD="none",
    SVIX_JWT_SECRET="placeholder-thirty-two-characters-long",
)

from airweave.platform.entities.metadata import TextualRepresentationBuilder
from airweave.platform.entities.notion import NotionPageEntity
from moat8_source_worker.sources.vendored import _sidecar_fields


class NotionSidecar(unittest.TestCase):
    def page(self, content):
        return NotionPageEntity.from_api(
            {"id": "aaaa0000-0000-4000-8000-000000000001"},
            breadcrumbs=[], content=content, properties_text="Status: Active",
        )

    def test_only_equal_content_is_removed_and_other_fields_keep_their_order(self):
        text = TextualRepresentationBuilder()
        for content in [None, "", " \t\n", "Одна строка 🛗\n日本語\n", ' "quote" \\ \x00 ', "body\n" * 200_000]:
            with self.subTest(content_length=None if content is None else len(content)):
                entity = self.page(content)
                dump = entity.model_dump(mode="json")
                original = [
                    {"field": name, "label": name.replace("_", " ").title(), "value": text._format_value(value)}
                    for name, value in text._extract_embeddable_fields(entity).items()
                ]
                fields = _sidecar_fields(text, entity, source="notion", dump=dump)
                self.assertEqual(fields, [field for field in original if field["field"] != "content"])
                self.assertEqual(dump["content"], content)
                self.assertIn({"field": "properties_text", "label": "Properties Text", "value": "Status: Active"}, fields)
                if content:
                    before = json.dumps({"entity": dump, "fields": original}, ensure_ascii=False).encode()
                    after = json.dumps({"entity": dump, "fields": fields}, ensure_ascii=False).encode()
                    self.assertGreater(len(before) - len(after), len(content.encode()))

    def test_other_sources_and_entity_classes_retain_content(self):
        class OtherPageEntity(NotionPageEntity):
            pass

        for source, entity in [("linear", self.page("body")), ("notion", OtherPageEntity(**self.page("body").model_dump()))]:
            with self.subTest(source=source, entity_type=type(entity).__name__):
                fields = _sidecar_fields(TextualRepresentationBuilder(), entity, source=source, dump=entity.model_dump(mode="json"))
                self.assertIn({"field": "content", "label": "Content", "value": "body"}, fields)

    def test_missing_non_string_or_different_raw_content_retains_sidecar(self):
        entity = self.page("body")
        for dump in [{}, {"content": None}, {"content": 7}, {"content": "different"}]:
            with self.subTest(dump=dump):
                fields = _sidecar_fields(TextualRepresentationBuilder(), entity, source="notion", dump=dump)
                self.assertIn({"field": "content", "label": "Content", "value": "body"}, fields)


if __name__ == "__main__":
    unittest.main()
