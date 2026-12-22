"""Focused source-generator regressions; Runtime/Exporter corpus coverage lives in the platform."""
import logging
import unittest

from airweave.platform.configs.config import (WordConfig, PowerPointConfig, OneDriveConfig, BoxConfig, OneNoteConfig, OutlookMailConfig, SharePointConfig)
from airweave.platform.entities.word import WordDocumentEntity
from airweave.platform.sources.word import WordSource
from airweave.platform.sources.powerpoint import PowerPointSource
from airweave.platform.sources.onedrive import OneDriveSource
from airweave.platform.sources.box import BoxSource
from airweave.platform.sources.onenote import OneNoteSource
from airweave.platform.sources.outlook_mail import OutlookMailSource
from airweave.platform.sources.sharepoint import SharePointSource
from airweave.platform.sources._readonly_graph import graph_values, graph_id
from vendored_smoke_shim import ShimHttpClient, ShimTokenProvider


class RemainingFiles(unittest.IsolatedAsyncioTestCase):
    async def test_word_resolves_drive_and_exhausts_nested_and_final_pages(self):
        base = "https://graph.microsoft.com/v1.0"
        pages = {
            base + "/me/drive": {"id": "drive+one", "name": "Drive"},
            base + "/me/drive/root/children": {"value": [{"id": "folder+", "name": "Nested", "folder": {}}, {"id": "legacy", "name": "old.docm", "file": {}}], "@odata.nextLink": base + "/me/drive/root/children?$skiptoken=last"},
            base + "/me/drive/items/folder%2B/children": {"value": [{"id": "nested", "name": "nested.docx", "description": "Nested prose", "file": {}}]},
            base + "/me/drive/root/children?$skiptoken=last": {"value": [{"id": "final", "name": "final.docx", "file": {}}]},
        }
        client = ShimHttpClient(lambda request: (200, pages[request.url]))
        source = await WordSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=client, config=WordConfig())
        entities = [entity async for entity in source.generate_entities()]
        self.assertEqual({entity.id for entity in entities}, {"legacy", "nested", "final"})
        self.assertTrue(all(entity.drive_id == "drive+one" for entity in entities))
        self.assertEqual(next(entity for entity in entities if entity.id == "nested").description, "Nested prose")
        self.assertEqual(next(entity for entity in entities if entity.id == "legacy").mime_type, "application/octet-stream")
        self.assertTrue(all(entity.web_url is None for entity in entities))
        self.assertTrue(all("description" in request.params["$select"] for request in client.calls if request.params and "/children" in request.url))

    def test_word_missing_dates_stay_absent_and_present_malformed_dates_refuse(self):
        entity = WordDocumentEntity.from_api({"id": "1", "name": "file.docx", "file": {}}, graph_base_url="https://graph.microsoft.com/v1.0")
        self.assertIsNone(entity.created_at)
        with self.assertRaises(ValueError):
            WordDocumentEntity.from_api({"id": "1", "name": "file.docx", "createdDateTime": "not a timestamp", "file": {}}, graph_base_url="https://graph.microsoft.com/v1.0")

    async def test_powerpoint_resolves_actual_drive_and_keeps_unsupported_legacy(self):
        base = "https://graph.microsoft.com/v1.0"
        pages = {base + "/me/drive": {"id": "d1"}, base + "/me/drive/root/children": {
            "value": [{"id": "x", "name": "old.pptm", "file": {}, "description": "plain"}]}}
        source = await PowerPointSource.create(auth=ShimTokenProvider("test"),
            logger=logging.getLogger("file-test"), http_client=ShimHttpClient(lambda r: (200, pages[r.url])), config=PowerPointConfig())
        entity = [entity async for entity in source.generate_entities()][0]
        self.assertEqual(entity.drive_id, "d1")
        self.assertEqual(entity.mime_type, "application/octet-stream")
        self.assertEqual(entity.description, "plain")
        self.assertIsNone(entity.web_url)

    async def test_onedrive_default_drive_nested_and_final_page(self):
        base = "https://graph.microsoft.com/v1.0"
        pages = {
            base + "/me/drive": {"id": "d+", "name": "Drive"},
            base + "/drives/d%2B/root/children": {"value": [{"id": "folder", "name": "Nested", "folder": {}}], "@odata.nextLink": base + "/drives/d%2B/root/children?$skiptoken=last"},
            base + "/drives/d%2B/root/children?$skiptoken=last": {"value": [{"id": "last", "name": "last.csv", "file": {}}]},
            base + "/drives/d%2B/items/folder/children": {"value": [{"id": "child", "name": "child.csv", "description": "description", "file": {}}]},
        }
        client = ShimHttpClient(lambda r: (200, pages[r.url]))
        source = await OneDriveSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=client, config=OneDriveConfig())
        entities = [entity async for entity in source.generate_entities()]
        self.assertEqual({entity.id for entity in entities}, {"d+", "folder", "last", "child"})
        self.assertEqual(entities[-1].drive_id, "d+")
        self.assertEqual(entities[-1].description, "description")
        self.assertFalse(any("/me/drives" in r.url or "approot" in r.url for r in client.calls))

    async def test_box_marker_continues_after_empty_page_and_comments_respect_actual_count(self):
        source = await BoxSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=ShimHttpClient(lambda r: (200, {})), config=BoxConfig())
        calls = []
        async def get(url, params):
            calls.append(params)
            if "comments" in url:
                return {"entries": [{"id": str(params["offset"] + 1), "message": "message"}], "total_count": 2, "limit": 1}
            if "marker" not in params:
                return {"entries": [], "next_marker": "last"}
            return {"entries": [{"id": "last"}], "next_marker": None}
        source._get = get
        self.assertEqual([entry async for entry in source._marker_entries("folders", {"limit": 1000})], [{"id": "last"}])
        comments = [entity async for entity in source._generate_comment_entities("1", "File", [])]
        self.assertEqual(len(comments), 2)
        self.assertEqual([p["offset"] for p in calls if "offset" in p], [0, 1])

    async def test_graph_cross_collection_or_cyclic_next_link_refuses_before_second_call(self):
        class Source:
            calls = 0
            async def _get(self, url, params):
                self.calls += 1
                return {"value": [], "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/messages/secret"}
        source = Source()
        with self.assertRaises(ValueError):
            [item async for item in graph_values(source, "https://graph.microsoft.com/v1.0/me/drive/root/children")]
        self.assertEqual(source.calls, 1)
        self.assertEqual(graph_id("opaque+="), "opaque%2B%3D")
        for value in ("opaque/id", "bad?x", "bad#x", "bad\\x", "bad\x00x"):
            with self.assertRaises(ValueError):
                graph_id(value)

    async def test_onenote_nested_groups_and_sections_are_explicit_collections(self):
        base = "https://graph.microsoft.com/v1.0/me/onenote"
        pages = {
            base + "/notebooks": {"value": [{"id": "nb", "displayName": "Notebook", "sections": [{"id": "untrusted-expanded"}]}]},
            base + "/notebooks/nb/sections": {"value": []},
            base + "/notebooks/nb/sectionGroups": {"value": [{"id": "g1", "displayName": "Group"}]},
            base + "/sectionGroups/g1/sections": {"value": []},
            base + "/sectionGroups/g1/sectionGroups": {"value": [{"id": "g2", "displayName": "Nested Group"}]},
            base + "/sectionGroups/g2/sections": {"value": [{"id": "s", "displayName": "Section"}]},
            base + "/sectionGroups/g2/sectionGroups": {"value": []},
            base + "/sections/s/pages": {"value": [{"id": "p", "title": "Page"}]},
        }
        source = await OneNoteSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=ShimHttpClient(lambda r: (200, pages[r.url])), config=OneNoteConfig())
        entities = [entity async for entity in source.generate_entities()]
        self.assertEqual([entity.entity_id for entity in entities], ["nb", "g1", "g2", "s", "p"])
        self.assertEqual([crumb.entity_id for crumb in entities[-1].breadcrumbs], ["nb", "g1", "g2", "s"])
        self.assertTrue(entities[-1].url.endswith("/pages/p/content"))
        self.assertNotIn("graph.microsoft.com", entities[-1].web_url)

    def test_sharepoint_canvas_keeps_horizontal_vertical_and_legacy_declared_html(self):
        html = SharePointSource._extract_page_content({"canvasLayout": {
            "horizontalSections": [{"columns": [{"webparts": [{"innerHtml": "<p>Horizontal</p>"}]}]}],
            "verticalSection": {"webparts": [{"data": {"innerHTML": "<p>Vertical</p>"}}]},
        }})
        self.assertEqual(html, "<p>Horizontal</p>\n\n<p>Vertical</p>")
        with self.assertRaises(ValueError):
            SharePointSource._extract_page_content({"canvasLayout": {"horizontalSections": "malformed"}})
        self.assertEqual(SharePointConfig(site_ids="tenant.sharepoint.com,a,b;tenant.sharepoint.com,c,d").site_ids.count(";"), 1)
        with self.assertRaises(ValueError):
            SharePointConfig(site_ids="tenant.sharepoint.com,a,b;tenant.sharepoint.com,a,b")

    async def test_outlook_never_fetches_attachment_json_bytes_or_initializes_delta(self):
        base = "https://graph.microsoft.com/v1.0"
        pages = {
            base + "/me/mailFolders": {"value": [{"id": "folder", "displayName": "Inbox", "wellKnownName": "inbox"}]},
            base + "/me/mailFolders/folder/messages": {"value": [{"id": "message+=", "subject": "Subject", "hasAttachments": True, "body": {"contentType": "text", "content": "plain <text>"}}]},
            base + "/me/messages/message%2B%3D/attachments": {"value": [
                {"id": "file", "name": "file.csv", "@odata.type": "#microsoft.graph.fileAttachment", "isInline": True},
                {"id": "reference", "name": "ref", "@odata.type": "#microsoft.graph.referenceAttachment"},
            ]},
        }
        class Files:
            def __init__(self): self.saved = []; self.downloads = []
            async def save_bytes(self, **kwargs): self.saved.append(kwargs)
            async def download_from_url(self, **kwargs): self.downloads.append(kwargs["entity"])
        files = Files()
        client = ShimHttpClient(lambda r: (200, pages[r.url]))
        source = await OutlookMailSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=client, config=OutlookMailConfig())
        entities = [entity async for entity in source.generate_entities(files=files)]
        self.assertEqual(len(entities), 3)
        self.assertEqual(files.saved[0]["content"], b"plain <text>")
        self.assertEqual(len(files.downloads), 1)
        self.assertTrue(files.downloads[0].is_inline)
        self.assertEqual(files.downloads[0].message_id, "message+=")
        self.assertTrue(all(r.headers["Prefer"] == 'IdType="ImmutableId"' for r in client.calls))
        self.assertTrue(all("delta" not in r.url and "contentBytes" not in str(r.params) for r in client.calls))

    async def test_box_comment_offset_ceiling_is_visible_incomplete(self):
        source = await BoxSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=ShimHttpClient(lambda r: (200, {})), config=BoxConfig())
        calls = []
        async def get(url, params):
            calls.append(params["offset"])
            return {"entries": [{"id": str(params["offset"] + i), "message": "comment"} for i in range(1000)], "total_count": 11001}
        source._get = get
        count = 0
        with self.assertRaisesRegex(ValueError, "coverage limit"):
            async for entity in source._generate_comment_entities("1", "File", []):
                count += 1
        self.assertEqual(count, 11000)
        self.assertEqual(calls[-1], 10000)

    async def test_sharepoint_reads_second_selected_site_and_propagates_failure(self):
        base = "https://graph.microsoft.com/v1.0"
        first, second = "tenant.sharepoint.com,a,b", "tenant.sharepoint.com,c,d"
        seen = []
        def respond(request):
            seen.append(request.url)
            if request.url == base + "/sites/" + graph_id(first):
                return 200, {"id": first, "displayName": "First"}
            if request.url == base + "/sites/" + graph_id(second):
                return 403, {"error": {"code": "accessDenied"}}
            return 200, {"value": []}
        source = await SharePointSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=ShimHttpClient(respond), config=SharePointConfig(site_ids=first + ";" + second))
        landed = []
        with self.assertRaises(Exception):
            async for entity in source.generate_entities():
                landed.append(entity)
        self.assertEqual(len(landed), 1)
        self.assertIn(base + "/sites/" + graph_id(second), seen)
        self.assertTrue(all("/users" not in url and "/groups" not in url and "/sites/root" not in url and "sensitivity" not in url for url in seen))

    def test_all_graph_entities_refuse_present_malformed_dates(self):
        import importlib
        for provider in ("onedrive", "onenote", "outlook_mail", "sharepoint", "word", "powerpoint"):
            parse = importlib.import_module("airweave.platform.entities." + provider)._parse_dt
            self.assertIsNone(parse(None))
            for invalid in ("", "not-a-date"):
                with self.subTest(provider=provider, invalid=invalid), self.assertRaises(ValueError):
                    parse(invalid)

    async def test_box_known_permission_denial_still_records_refusal_recipe(self):
        source = await BoxSource.create(auth=ShimTokenProvider("test"), logger=logging.getLogger("file-test"), http_client=ShimHttpClient(lambda r: (200, {})), config=BoxConfig())
        class Files:
            count = 0
            async def download_from_url(self, **kwargs): self.count += 1
        files = Files()
        await source._maybe_download_file(object(), files, is_box_note=True, can_download=False)
        self.assertEqual(files.count, 1)


if __name__ == "__main__":
    unittest.main()
