"""Library-delegated XML receives the same no-DTD gate as our own XML."""
import io
from pathlib import Path
import unittest
from zipfile import ZipFile

from moat8_converter import books, documents
from moat8_converter.protocol import Refused

FIXTURES = Path(__file__).parent


def rewritten(body, part, replacement):
    output = io.BytesIO()
    with ZipFile(io.BytesIO(body)) as source, ZipFile(output, 'w') as target:
        for info in source.infolist():
            value = source.read(info.filename)
            target.writestr(info, replacement(value) if info.filename == part else value)
    return output.getvalue()


class XmlSecurity(unittest.TestCase):
    def test_relationship_targets_cannot_hide_xml_behind_binary_or_foreign_declarations(self):
        from moat8_converter.sniff import sniff
        base = FIXTURES.parent / 'fixtures/documents/report.docx'
        attack = b'<!DOCTYPE w:document><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>acceptedDTD</w:t></w:r></w:p></w:body></w:document>'
        for declaration in (
            b'<fake:Override PartName="/custom/main" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
            b'<Override PartName="/custom/main" ContentType="application/octet-stream"/>',
        ):
            with self.subTest(declaration=declaration):
                output = io.BytesIO()
                with ZipFile(base) as source, ZipFile(output, 'w') as target:
                    for entry in source.infolist():
                        value = source.read(entry.filename)
                        if entry.filename == 'word/document.xml':
                            continue
                        if entry.filename == '_rels/.rels':
                            value = value.replace(b'word/document.xml', b'custom/main')
                        elif entry.filename == '[Content_Types].xml':
                            value = b'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types" xmlns:fake="urn:fake">' + declaration + b'</Types>'
                        target.writestr(entry, value)
                    target.writestr('custom/main', attack)
                for reader in (documents.convert, sniff):
                    with self.assertRaises(Refused) as caught:
                        reader('docx', output.getvalue()) if reader is documents.convert else reader(output.getvalue(), 'docx')
                    self.assertEqual(caught.exception.reason, 'malformed')

    def test_extensionless_subordinate_parts_are_guarded_even_with_false_relationship_types(self):
        cases = [
            ('docx', FIXTURES.parent / 'fixtures/documents/report.docx', 'word/styles.xml', 'word/_rels/document.xml.rels', b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rStyle" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="custom/styles"/></Relationships>', documents.convert),
            ('xlsx', FIXTURES / 'fixtures/books/cells.xlsx', 'xl/worksheets/sheet1.xml', 'xl/_rels/workbook.xml.rels', None, books.convert),
        ]
        for format, path, part, relationship, replacement, reader in cases:
            for encoding in ('utf-8', 'utf-16', 'utf-16-le', 'utf-16-be', 'utf-32'):
                with self.subTest(format=format, encoding=encoding):
                    output = io.BytesIO()
                    with ZipFile(path) as source, ZipFile(output, 'w') as target:
                        for entry in source.infolist():
                            value = source.read(entry.filename)
                            if entry.filename == part:
                                # Leading whitespace is legal before a DOCTYPE, also without a BOM.
                                text = value.decode().removeprefix('<?xml version="1.0"?>')
                                if text.startswith('<?xml'):
                                    text = text[text.index('?>') + 2:]
                                target.writestr('word/custom/styles' if format == 'docx' else 'xl/custom/sheet', ('  <!DOCTYPE root>' + text).encode(encoding))
                                continue
                            if entry.filename == relationship:
                                value = value.replace(b'</Relationships>', replacement[replacement.index(b'<Relationship Id='):replacement.index(b'</Relationships>')] + b'</Relationships>') if replacement is not None else value.replace(b'/xl/worksheets/sheet1.xml', b'/xl/custom/sheet').replace(b'worksheets/sheet1.xml', b'custom/sheet').replace(b'/relationships/worksheet', b'/relationships/image')
                            target.writestr(entry, value)
                    with self.assertRaises(Refused) as caught:
                        reader(format, output.getvalue())
                    self.assertEqual(caught.exception.reason, 'malformed')

    def test_foreign_metadata_elements_do_not_reclassify_binary_parts(self):
        for format, metadata, declarations in [
            ('docx', '[Content_Types].xml', b'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types" xmlns:fake="urn:fake"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><fake:Override PartName="/custom/binary" ContentType="application/xml"/></Types>'),
            ('odt', 'META-INF/manifest.xml', b'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" xmlns:fake="urn:fake"><fake:file-entry manifest:full-path="custom/binary" manifest:media-type="text/xml"/></manifest:manifest>'),
        ]:
            with self.subTest(format=format):
                source_path = FIXTURES.parent / ('fixtures/documents/report.' + format)
                output = io.BytesIO()
                with ZipFile(source_path) as source, ZipFile(output, 'w') as target:
                    for entry in source.infolist():
                        if entry.filename != metadata:
                            target.writestr(entry, source.read(entry.filename))
                    target.writestr(metadata, declarations)
                    target.writestr('custom/binary', b'ordinary binary, not XML')
                    # Real embedded package/compound file bytes, and common binary image openings.
                    target.writestr('custom/package', source_path.read_bytes())
                    target.writestr('custom/ole', (FIXTURES.parent / 'fixtures/documents/encrypted.docx').read_bytes())
                    for name, binary in [('png', b'\x89PNG\r\n\x1a\n'), ('jpeg', b'\xff\xd8\xff\xe0'), ('gif', b'GIF89a')]:
                        target.writestr('custom/' + name, binary)
                self.assertEqual(documents.convert(format, output.getvalue()), documents.convert(format, source_path.read_bytes()))

    def test_metadata_namespace_collisions_cannot_hide_xml_parts(self):
        from moat8_converter.sniff import sniff
        cases = [
            ('docx', FIXTURES.parent / 'fixtures/documents/report.docx', '[Content_Types].xml',
             b'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types" xmlns:fake="urn:fake"><Override PartName="/custom/main" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml" fake:ContentType="application/octet-stream"/></Types>'),
            ('odt', FIXTURES.parent / 'fixtures/documents/report.odt', 'META-INF/manifest.xml',
             b'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" xmlns:fake="urn:fake"><manifest:file-entry manifest:full-path="custom/main" manifest:media-type="text/xml" fake:media-type="application/octet-stream"/></manifest:manifest>'),
        ]
        for format, path, metadata, declarations in cases:
            with self.subTest(format=format):
                output = io.BytesIO()
                with ZipFile(path) as source, ZipFile(output, 'w') as target:
                    for entry in source.infolist():
                        if entry.filename != metadata:
                            value = source.read(entry.filename)
                            if format == 'docx' and entry.filename == '_rels/.rels':
                                value = value.replace(b'word/document.xml', b'custom/main')
                            target.writestr(entry, value)
                    target.writestr(metadata, declarations)
                    target.writestr('custom/main', b'<!DOCTYPE w:document><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>acceptedDTD</w:t></w:r></w:p></w:body></w:document>')
                for reader in (documents.convert, sniff):
                    with self.assertRaises(Refused) as caught:
                        reader(format, output.getvalue()) if reader is documents.convert else reader(output.getvalue(), format)
                    self.assertEqual(caught.exception.reason, 'malformed')

    def test_library_worksheet_rejects_benign_doctype(self):
        body = (FIXTURES / 'fixtures/books/cells.xlsx').read_bytes()
        body = rewritten(body, 'xl/worksheets/sheet1.xml', lambda xml: b'<!DOCTYPE worksheet>' + xml)
        with self.assertRaises(Refused) as caught:
            books.convert('xlsx', body)
        self.assertEqual(caught.exception.reason, 'malformed')

    def test_delegated_parts_refuse_dtd_and_entities_across_formats(self):
        cases = [
            ('docx', FIXTURES.parent / 'fixtures/documents/report.docx', 'word/document.xml', documents.convert),
            ('pptx', FIXTURES.parent / 'fixtures/documents/pitch.pptx', 'ppt/slides/slide1.xml', documents.convert),
            ('xlsx', FIXTURES / 'fixtures/books/cells.xlsx', 'xl/worksheets/sheet1.xml', books.convert),
            ('odt', FIXTURES.parent / 'fixtures/documents/report.odt', 'content.xml', documents.convert),
            ('odp', FIXTURES.parent / 'fixtures/documents/pitch.odp', 'content.xml', documents.convert),
            ('ods', FIXTURES / 'fixtures/books/cells.ods', 'content.xml', books.convert),
        ]
        attacks = [
            b'<!DOCTYPE root><root/>',
            b'<!DOCTYPE root [<!ENTITY local "entity content">]><root>&local;</root>',
            b'<!DOCTYPE root SYSTEM "https://example.test/external.dtd"><root/>',
            b'<!DOCTYPE root [<!ENTITY local SYSTEM "file:///etc/passwd">]><root>&local;</root>',
            b'<!DOCTYPE root [<!ENTITY local SYSTEM "https://example.test/private">]><root>&local;</root>',
            '<!DOCTYPE root><root/>'.encode('utf-16'),
        ]
        for format, path, part, convert in cases:
            for attack in attacks:
                with self.subTest(format=format, attack=attack[:60]):
                    body = rewritten(path.read_bytes(), part, lambda _: attack)
                    with self.assertRaises(Refused) as caught:
                        convert(format, body)
                    self.assertEqual(caught.exception.reason, 'malformed')

    def test_xml_relationships_and_declared_non_xml_suffix_are_guarded(self):
        from moat8_converter.sniff import sniff
        base = (FIXTURES.parent / 'fixtures/documents/report.docx').read_bytes()
        for mode in ('relationship', 'override', 'default', 'actual-main'):
            with self.subTest(mode=mode):
                output = io.BytesIO()
                with ZipFile(io.BytesIO(base)) as source, ZipFile(output, 'w') as target:
                    for info in source.infolist():
                        value = source.read(info.filename)
                        if mode == 'relationship' and info.filename == '_rels/.rels':
                            value = b'<!DOCTYPE Relationships><Relationships/>'
                        elif mode in ('override', 'default') and info.filename == '[Content_Types].xml':
                            declaration = b'<Override PartName="/custom/main" ContentType="application/custom+xml"/>' if mode == 'override' else b'<Default Extension="payload" ContentType="application/xml"/>'
                            value = value.replace(b'</Types>', declaration + b'</Types>')
                        elif mode == 'actual-main' and info.filename == '_rels/.rels':
                            value = value.replace(b'word/document.xml', b'custom/main')
                        elif mode == 'actual-main' and info.filename == '[Content_Types].xml':
                            value = value.replace(b'/word/document.xml', b'/custom/main')
                        if mode == 'actual-main' and info.filename == 'word/document.xml':
                            target.writestr('custom/main', b'<!DOCTYPE root><root/>')
                        else:
                            target.writestr(info, value)
                    if mode in ('override', 'default'):
                        target.writestr('custom/main' if mode == 'override' else 'custom/main.payload', b'<!DOCTYPE root><root/>')
                for convert in (documents.convert, sniff):
                    with self.assertRaises(Refused) as caught:
                        if convert is sniff:
                            convert(output.getvalue(), 'docx')
                        else:
                            convert('docx', output.getvalue())
                    self.assertEqual(caught.exception.reason, 'malformed')
