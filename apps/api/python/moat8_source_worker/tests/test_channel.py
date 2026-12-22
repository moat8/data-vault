"""Frame byte boundaries, without a fork or a provider."""

import json
import os
import tempfile
import unittest

from moat8_source_worker.channel import MAX_FRAME_BYTES, FrameTooLarge, Outbound


class FrameCeiling(unittest.TestCase):
    def test_exact_64_mib_frame_passes_and_one_more_byte_is_rejected_before_write(self):
        frame = {"kind": "entity", "entity": ""}
        envelope_bytes = len(json.dumps(frame, separators=(",", ":")).encode())
        frame["entity"] = "x" * (MAX_FRAME_BYTES - envelope_bytes)
        with tempfile.TemporaryFile() as captured:
            outbound = Outbound(os.dup(captured.fileno()))
            try:
                outbound.send(frame)
                self.assertEqual(captured.tell(), MAX_FRAME_BYTES + 1)  # Newline is outside the frame.
                frame["entity"] += "x"
                with self.assertRaises(FrameTooLarge):
                    outbound.send(frame)
                self.assertEqual(captured.tell(), MAX_FRAME_BYTES + 1)
            finally:
                outbound.close()


if __name__ == "__main__":
    unittest.main()
