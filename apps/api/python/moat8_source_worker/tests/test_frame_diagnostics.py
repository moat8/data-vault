"""Oversized entity diagnostics contain sizes and counters, never provider values."""

import asyncio
import contextlib
import io
import json
import os
import tempfile
import unittest
from unittest.mock import patch

from moat8_source_worker.channel import Outbound
from moat8_source_worker.run import _entity_size_diagnostics, run_one_job


class FrameDiagnostics(unittest.TestCase):
    def test_sizes_use_wire_utf8_and_json_escaping(self):
        content = 'Я🛗\n"\\\x00'
        entity = {
            "content": content,
            "content_blocks_count": 109,
            "max_depth": 3,
            "moat8": {"entityType": "NotionPageEntity", "fields": [
                {"field": "content", "label": "Private label", "value": content},
            ]},
        }
        diagnostic = _entity_size_diagnostics(entity)
        self.assertEqual(diagnostic["entity_type"], "NotionPageEntity")
        self.assertEqual(diagnostic["content_utf8_bytes"], len(content.encode("utf-8")))
        self.assertEqual(diagnostic["json_value_bytes"]["content"], len(json.dumps(content, ensure_ascii=False).encode("utf-8")))
        self.assertEqual(diagnostic["sidecar_content_copies"], 1)
        self.assertEqual(diagnostic["content_blocks_count"], 109)
        self.assertEqual(diagnostic["max_depth"], 3)

    def test_unknown_types_and_invalid_counters_do_not_leak_values(self):
        secret = "private-name@example.invalid"
        diagnostic = _entity_size_diagnostics({
            "moat8": {"entityType": secret, "fields": secret},
            "content_blocks_count": secret, "max_depth": True, secret: secret,
        })
        self.assertEqual(diagnostic["entity_type"], "other")
        self.assertNotIn("content_blocks_count", diagnostic)
        self.assertNotIn("max_depth", diagnostic)
        self.assertNotIn(secret, json.dumps(diagnostic))


class FailedFrameLogging(unittest.IsolatedAsyncioTestCase):
    async def failed_read(self, entity):
        class Run:
            async def entities(self):
                yield {"n": 1}
                yield entity
                yield {"n": 3}

        class Inbound:
            def __init__(self):
                self.frames = asyncio.Queue()
                self.frames.put_nowait({"kind": "job", "source": "fixture.entities"})

            async def next_frame(self):
                return await self.frames.get()

            def finished(self):
                pass

        stderr = io.StringIO()
        with tempfile.TemporaryFile() as captured:
            outbound = Outbound(os.dup(captured.fileno()))
            try:
                with patch("moat8_source_worker.channel.MAX_FRAME_BYTES", 4096), \
                     patch("moat8_source_worker.run.resolve", return_value=lambda *_args: Run()), \
                     contextlib.redirect_stderr(stderr):
                    await run_one_job(Inbound(), outbound)
                captured.seek(0)
                frames = [json.loads(line) for line in captured]
            finally:
                outbound.close()
        return frames, stderr.getvalue()

    async def test_real_send_failure_reaches_failed_reason_without_private_data(self):
        secret = "private-name@example.invalid"
        content = (secret + ' Я🛗\n"\\') * 300
        entity = {
            "entity_id": secret, "name": secret, "url": "https://private.invalid/" + secret,
            "content": content, "properties": {secret: secret},
            "properties_text": secret, "property_entities": [{secret: secret}],
            "moat8": {"entityType": "NotionPageEntity", "fields": [
                {"field": "properties_text", "label": secret, "value": secret},
            ]},
            "content_blocks_count": 109, "max_depth": 3, secret: secret,
        }
        frames, stderr = await self.failed_read(entity)

        self.assertEqual([frame["kind"] for frame in frames], ["entity", "failed"])
        reason = frames[1]["outcome"]["reason"]
        self.assertEqual(frames[1]["outcome"]["kind"], "fatal")
        self.assertIn("FrameTooLarge", reason)
        diagnostic = json.loads(reason.split("; entity_size=", 1)[1])
        self.assertEqual(diagnostic["entity_index"], 2)
        self.assertEqual(diagnostic["sidecar_content_copies"], 0)
        self.assertGreater(diagnostic["json_value_bytes"]["properties"], 0)
        self.assertLess(len(reason), 2048)
        self.assertNotIn(secret, reason + stderr)
        self.assertNotIn("private.invalid", reason + stderr)

    async def test_diagnostic_memory_failure_does_not_mask_original_frame_error(self):
        with patch("moat8_source_worker.run._entity_size_diagnostics", side_effect=MemoryError):
            frames, _stderr = await self.failed_read({"content": "x" * 5000})
        self.assertEqual(frames[1]["outcome"]["kind"], "fatal")
        reason = frames[1]["outcome"]["reason"]
        self.assertIn("FrameTooLarge", reason)
        self.assertIn('"diagnostics_unavailable":true', reason)


if __name__ == "__main__":
    unittest.main()
