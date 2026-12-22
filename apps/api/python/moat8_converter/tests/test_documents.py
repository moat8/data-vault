from pathlib import Path
import unittest

from moat8_converter.documents import convert
from moat8_converter.protocol import Refused

FIXTURES = Path(__file__).parents[1] / 'fixtures' / 'documents'


class Documents(unittest.TestCase):
    def golden(self, name, format):
        expected = (FIXTURES / (name + '.md')).read_text().removesuffix('\n')
        self.assertEqual(convert(format, (FIXTURES / name).read_bytes()), [('', '', 'md', expected)])

    def refused(self, format, body, reason):
        with self.assertRaises(Refused) as caught:
            convert(format, body)
        self.assertEqual(caught.exception.reason, reason)

    def test_pdf_preserves_page_order_and_marks_missing_text(self):
        self.golden('text.pdf', 'pdf')
        self.golden('half-scanned.pdf', 'pdf')
        self.refused('pdf', (FIXTURES / 'scanned.pdf').read_bytes(), 'no_text')
        self.refused('pdf', (FIXTURES / 'encrypted.pdf').read_bytes(), 'encrypted')
        self.refused('pdf', b'%PDF-broken', 'malformed')

    def test_docx_renders_headings_and_refuses_empty_documents(self):
        self.golden('report.docx', 'docx')
        self.refused('docx', (FIXTURES / 'empty.docx').read_bytes(), 'no_text')

    def test_pptx_preserves_slides_groups_tables_notes_and_hidden_slides(self):
        self.golden('pitch.pptx', 'pptx')
        self.refused('pptx', (FIXTURES / 'empty.pptx').read_bytes(), 'no_text')

    def test_odf_preserves_structure_whitespace_tables_and_notes(self):
        self.golden('report.odt', 'odt')
        self.golden('pitch.odp', 'odp')
        for format in ('odt', 'odp'):
            self.refused(format, (FIXTURES / ('empty.' + format)).read_bytes(), 'no_text')

    def test_encrypted_docx_is_refused_before_any_document_reader(self):
        from moat8_converter.sniff import sniff
        with self.assertRaises(Refused) as caught:
            sniff((FIXTURES / 'encrypted.docx').read_bytes(), 'docx')
        self.assertEqual(caught.exception.reason, 'encrypted')

    def test_output_count_is_total_utf8_text_and_dtd_is_never_expanded(self):
        self.refused('odt', (FIXTURES / 'output-too-large.odt').read_bytes(), 'output_too_large')
        self.refused('odt', (FIXTURES / 'dtd.odt').read_bytes(), 'malformed')

    def test_pdf_whitespace_is_still_a_text_layer(self):
        self.assertEqual(convert('pdf', (FIXTURES / 'whitespace.pdf').read_bytes()), [('', '', 'md', ' ')])
