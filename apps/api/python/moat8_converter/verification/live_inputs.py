"""Prepare synthetic owner-upload files and independent goldens; never access Drive."""
import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import shutil
import zlib
from zipfile import ZipFile

PACKAGE = Path(__file__).resolve().parents[1]
PASSWORD = 'Moat8-live-test-21'  # Public fixture password, never an account credential.


def raster_pdf(path, half=False):
    from PIL import Image, ImageDraw
    image = Image.new('RGB', (800, 1000), 'white')
    ImageDraw.Draw(image).text((80, 160), 'Raster-only scan. No text layer.', fill='black', font_size=32)
    compressed = zlib.compress(image.tobytes())
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'',
               b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
               f'<< /Type /XObject /Subtype /Image /Width 800 /Height 1000 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length {len(compressed)} >>\nstream\n'.encode() + compressed + b'\nendstream']
    streams = ([b'BT /F1 12 Tf 72 720 Td (First page) Tj ET'] if half else []) + [b'q 480 0 0 600 60 100 cm /Im1 Do Q']
    kids = []
    for stream in streams:
        page = len(objects) + 1
        kids.append(f'{page} 0 R')
        objects.extend([f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents {page + 1} 0 R >>'.encode(), f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'\nendstream'])
    objects[1] = f'<< /Type /Pages /Kids [{" ".join(kids)}] /Count {len(streams)} >>'.encode()
    body, offsets = bytearray(b'%PDF-1.4\n'), [0]
    for index, obj in enumerate(objects, 1):
        offsets.append(len(body))
        body.extend(f'{index} 0 obj\n'.encode() + obj + b'\nendobj\n')
    xref = len(body)
    body.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
    body.extend(b''.join(f'{offset:010d} 00000 n \n'.encode() for offset in offsets[1:]))
    body.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    path.write_bytes(body)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    args = parser.parse_args()
    upload, expected = args.directory / 'upload', args.directory / 'expected'
    upload.mkdir(parents=True, exist_ok=True)
    expected.mkdir(parents=True, exist_ok=True)
    documents, books = PACKAGE / 'fixtures/documents', PACKAGE / 'tests/fixtures/books'
    cases, book_results = [], {}
    def add(name, format, result):
        path = upload / name
        cases.append({'name': name, 'format': format, 'bytes': path.stat().st_size,
                      'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'expected': result})
    for name in ('text.pdf', 'report.docx', 'pitch.pptx', 'report.odt', 'pitch.odp'):
        shutil.copyfile(documents / name, upload / name)
        text = (documents / (name + '.md')).read_text().removesuffix('\n')
        (expected / (name + '.md')).write_text(text)
        add(name, name.rsplit('.', 1)[1], [['', '', 'md', text]])
    for format in ('xlsx', 'xls', 'ods'):
        name = 'cells.' + format
        shutil.copyfile(books / name, upload / name)
        keys = ('7', '2') if format == 'xlsx' else ('Data', 'Empty')
        csv = (books / (format + '-data.csv')).read_bytes().decode()
        (expected / (name + '-Data.csv')).write_bytes(csv.encode())
        (expected / (name + '-Empty.csv')).write_bytes(b'')
        book_results[format] = [[keys[0], 'Data', 'csv', csv], [keys[1], 'Empty', 'csv', '']]
        add(name, format, book_results[format])
    raster_pdf(upload / 'scanned.pdf')
    add('scanned.pdf', 'pdf', 'no_text')
    raster_pdf(upload / 'half-scanned.pdf', half=True)
    half = 'First page\n\n<!-- page 2: no text -->'
    (expected / 'half-scanned.pdf.md').write_text(half)
    add('half-scanned.pdf', 'pdf', [['', '', 'md', half]])
    # Fixture-only tool: produce genuine ECMA-376 Agile encryption, then prove
    # decryption/integrity round-trip before calling this an encrypted DOCX.
    import msoffcrypto
    from msoffcrypto.format.ooxml import OOXMLFile
    plain = args.directory / 'encrypted-plain.docx'
    with ZipFile(documents / 'report.docx') as source, ZipFile(plain, 'w') as target:
        for info in source.infolist():
            body = source.read(info.filename)
            if info.filename == 'word/document.xml':
                paragraphs = b'<w:p><w:r><w:t>Encrypted live test paragraph.</w:t></w:r></w:p>' * 200
                body = body.replace(b'<w:body>', b'<w:body>' + paragraphs)
            # A genuinely populated document avoids the tiny-input integrity
            # failure observed with tool 6.0.0; integrity remains mandatory.
            target.writestr(info.filename, body)
    with plain.open('rb') as source, (upload / 'encrypted.docx').open('wb') as target:
        OOXMLFile(source).encrypt(PASSWORD, target)
    with (upload / 'encrypted.docx').open('rb') as source:
        office = msoffcrypto.OfficeFile(source)
        assert office.is_encrypted()
        office.load_key(password=PASSWORD, verify_password=True)
        decrypted = BytesIO()
        office.decrypt(decrypted, verify_integrity=True)
        assert decrypted.getvalue() == plain.read_bytes()
    add('encrypted.docx', 'docx', 'encrypted')
    # Keep both data sheets and stable sheetId=7; remove the chartsheet from
    # workbook metadata, retaining the independently known CSV/cache values.
    from xml.etree import ElementTree
    with ZipFile(books / 'cells.xlsx') as source, ZipFile(upload / 'two-sheet.xlsx', 'w') as target:
        for info in source.infolist():
            body = source.read(info.filename)
            if info.filename == 'xl/workbook.xml':
                root = ElementTree.fromstring(body)
                sheets = root.find('{http://schemas.openxmlformats.org/spreadsheetml/2006/main}sheets')
                for sheet in list(sheets):
                    if sheet.attrib['name'] == 'Chart':
                        sheets.remove(sheet)
                body = ElementTree.tostring(root)
            target.writestr(info, body)
    add('two-sheet.xlsx', 'xlsx', book_results['xlsx'])
    shutil.copyfile(books / 'cells.ods', upload / 'book.ods')
    add('book.ods', 'ods', book_results['ods'])
    with ZipFile(upload / 'two-sheet.xlsx') as source, ZipFile(args.directory / 'two-sheet-renamed.xlsx', 'w') as target:
        for info in source.infolist():
            body = source.read(info.filename)
            if info.filename == 'xl/workbook.xml':
                body = body.replace(b'name="Data"', b'name="Renamed"')
            target.writestr(info, body)
    (args.directory / 'expected.json').write_text(json.dumps(cases, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'upload_directory': str(upload), 'files': len(cases), 'encrypted_roundtrip': 'PASS'}))


if __name__ == '__main__':
    main()
