"""Run with the fork on PYTHONPATH and the Dockerfile's four pinned dependencies."""

import importlib
import importlib.util
import os
import unittest


class CleanCodeImports(unittest.TestCase):
    def test_sources_import_and_extension_metadata_needs_no_detector(self):
        self.assertIsNone(importlib.util.find_spec("chardet"))
        os.environ.update(
            FIRST_SUPERUSER="worker@invalid",
            FIRST_SUPERUSER_PASSWORD="none",
            ENCRYPTION_KEY="none",
            STATE_SECRET="placeholder-thirty-two-characters-long",
            POSTGRES_HOST="unreachable.invalid",
            POSTGRES_USER="none",
            POSTGRES_PASSWORD="none",
            SVIX_JWT_SECRET="placeholder-thirty-two-characters-long",
        )
        for source, class_name in (
            ("github", "GitHubSource"),
            ("gitlab", "GitLabSource"),
            ("bitbucket", "BitbucketSource"),
        ):
            with self.subTest(source=source):
                module = importlib.import_module(f"airweave.platform.sources.{source}")
                self.assertTrue(callable(getattr(module, class_name).create))
        from airweave.platform.utils.file_extensions import (
            get_language_for_extension,
            is_likely_text_extension,
            is_text_by_content_analysis,
        )

        self.assertEqual(get_language_for_extension(".py"), "Python")
        self.assertTrue(is_likely_text_extension(".py"))
        self.assertFalse(is_likely_text_extension(".zip"))
        self.assertFalse(is_text_by_content_analysis(b""))
        with self.assertRaises(ModuleNotFoundError):
            is_text_by_content_analysis(b"legacy content")


if __name__ == "__main__":
    unittest.main()
