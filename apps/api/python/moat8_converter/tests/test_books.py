import unittest
from pathlib import Path
from moat8_converter import books

FIXTURES = Path(__file__).parent / 'fixtures' / 'books'


class Books(unittest.TestCase):
    def test_xlsx_cells_and_stable_key(self):
        artifacts = books.convert('xlsx', (FIXTURES / 'cells.xlsx').read_bytes())
        self.assertEqual(artifacts, [('7', 'Data', 'csv', (FIXTURES / 'xlsx-data.csv').read_bytes().decode()), ('2', 'Empty', 'csv', '')])

    def test_xls_golden_and_empty_sheet(self):
        self.assertEqual(books.convert('xls', (FIXTURES / 'cells.xls').read_bytes()), [('Data', 'Data', 'csv', (FIXTURES / 'xls-data.csv').read_bytes().decode()), ('Empty', 'Empty', 'csv', '')])

    def test_ods_golden_and_empty_sheet(self):
        self.assertEqual(books.convert('ods', (FIXTURES / 'cells.ods').read_bytes()), [('Data', 'Data', 'csv', (FIXTURES / 'ods-data.csv').read_bytes().decode()), ('Empty', 'Empty', 'csv', '')])

    def test_xlsx_rename_changes_title_but_keeps_key(self):
        from io import BytesIO
        from zipfile import ZipFile
        output = BytesIO()
        with ZipFile(FIXTURES / 'cells.xlsx') as source, ZipFile(output, 'w') as target:
            for info in source.infolist():
                body = source.read(info.filename)
                if info.filename == 'xl/workbook.xml':
                    body = body.replace(b'name="Data"', 'name="Бюджет"'.encode())
                target.writestr(info, body)
        self.assertEqual(books.convert('xlsx', output.getvalue())[0], ('7', 'Бюджет', 'csv', (FIXTURES / 'xlsx-data.csv').read_bytes().decode()))

    def test_all_empty_books_refuse_no_text(self):
        from moat8_converter.protocol import Refused
        for format in ('xlsx', 'xls', 'ods'):
            with self.subTest(format=format), self.assertRaises(Refused) as caught:
                books.convert(format, (FIXTURES / ('empty.' + format)).read_bytes())
            self.assertEqual(caught.exception.reason, 'no_text')

    def test_malformed_and_encrypted_books_refuse(self):
        from moat8_converter.protocol import Refused
        for format, body, reason in [(format, b'invalid', 'malformed') for format in ('xlsx', 'xls', 'ods')] + [('xls', (FIXTURES / 'encrypted.xls').read_bytes(), 'encrypted')]:
            with self.subTest(format=format, reason=reason), self.assertRaises(Refused) as caught:
                books.convert(format, body)
            self.assertEqual(caught.exception.reason, reason)

    def test_output_ceiling_is_a_refusal_never_a_truncated_sheet(self):
        from unittest.mock import patch
        from moat8_converter.protocol import Refused
        with patch.object(books, 'OUTPUT_LIMIT', 16), self.assertRaises(Refused) as caught:
            books.convert('xlsx', (FIXTURES / 'cells.xlsx').read_bytes())
        self.assertEqual(caught.exception.reason, 'output_too_large')

    def test_benign_doctype_is_refused_even_without_entities(self):
        from io import BytesIO
        from zipfile import ZipFile
        from moat8_converter.protocol import Refused
        output = BytesIO()
        with ZipFile(FIXTURES / 'cells.xlsx') as source, ZipFile(output, 'w') as target:
            for info in source.infolist():
                body = source.read(info.filename)
                if info.filename == 'xl/workbook.xml':
                    body = b'<!DOCTYPE workbook>' + body
                target.writestr(info, body)
        with self.assertRaises(Refused) as caught:
            books.convert('xlsx', output.getvalue())
        self.assertEqual(caught.exception.reason, 'malformed')

    def test_ods_benign_doctype_is_refused_even_without_entities(self):
        from io import BytesIO
        from zipfile import ZipFile
        from moat8_converter.protocol import Refused
        output = BytesIO()
        with ZipFile(FIXTURES / 'cells.ods') as source, ZipFile(output, 'w') as target:
            for info in source.infolist():
                body = source.read(info.filename)
                if info.filename == 'content.xml':
                    body = body.replace(b'?>', b'?><!DOCTYPE office:document-content>', 1)
                target.writestr(info, body)
        with self.assertRaises(Refused) as caught:
            books.convert('ods', output.getvalue())
        self.assertEqual(caught.exception.reason, 'malformed')
