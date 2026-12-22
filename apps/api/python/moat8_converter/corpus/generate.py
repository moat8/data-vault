"""Deterministic corpus generation; no parser dependencies, downloads or committed bombs."""
import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import random
import struct
from zipfile import ZipFile, ZIP_STORED, ZIP_DEFLATED

PACKAGE = Path(__file__).resolve().parents[1]
FIXTURES = {
    'pdf': PACKAGE / 'fixtures/documents/text.pdf',
    'docx': PACKAGE / 'fixtures/documents/report.docx',
    'pptx': PACKAGE / 'fixtures/documents/pitch.pptx',
    'odt': PACKAGE / 'fixtures/documents/report.odt',
    'odp': PACKAGE / 'fixtures/documents/pitch.odp',
    **{format: PACKAGE / f'tests/fixtures/books/cells.{format}' for format in ('xlsx', 'xls', 'ods')},
}


def archive(parts, compression=ZIP_STORED):
    output = BytesIO()
    with ZipFile(output, 'w', compression) as target:
        for name, body in parts.items():
            # Fixed timestamps make hashes stable across regeneration.
            from zipfile import ZipInfo
            info = ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = compression
            target.writestr(info, body)
    return output.getvalue()


def parts(body):
    with ZipFile(BytesIO(body)) as source:
        return {name: source.read(name) for name in source.namelist()}


def directory_patch(body, offset, value, size=4):
    result = bytearray(body)
    struct.pack_into('<I' if size == 4 else '<H', result, result.index(b'PK\1\2') + offset, value)
    return bytes(result)


def pdf(objects):
    body = bytearray(b'%PDF-1.7\n')
    offsets = [0]
    for index, object in enumerate(objects, 1):
        offsets.append(len(body))
        body.extend(f'{index} 0 obj\n{object}\nendobj\n'.encode())
    xref = len(body)
    body.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
    body.extend(b''.join(f'{offset:010d} 00000 n \n'.encode() for offset in offsets[1:]))
    body.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    return bytes(body), xref


def generate(directory):
    directory.mkdir(parents=True, exist_ok=True)
    cases = []
    def add(id, format, body, expected, rule, name=None):
        path = f'{id}.{format}'
        (directory / path).write_bytes(body)
        cases.append(dict(id=id, format=format, name=name or path, path=path, sha256=hashlib.sha256(body).hexdigest(), expected=expected, rule=rule, deadline=31))

    normal_body = archive({'mimetype': b'application/vnd.oasis.opendocument.text', 'content.xml': b'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Ordinary request</text:p></office:text></office:body></office:document-content>'})
    add('normal', 'odt', normal_body, [['', '', 'md', 'Ordinary request']], '§4.5 ordinary conversion')
    normal = cases[-1].copy()
    rng = random.Random(250014)
    for format, fixture in FIXTURES.items():
        body = fixture.read_bytes()
        if format in ('xlsx', 'xls', 'ods'):
            keys = ('7', '2') if format == 'xlsx' else ('Data', 'Empty')
            golden = [[keys[0], 'Data', 'csv', (PACKAGE / f'tests/fixtures/books/{format}-data.csv').read_bytes().decode()], [keys[1], 'Empty', 'csv', '']]
        else:
            golden = [['', '', 'md', fixture.with_name(fixture.name + '.md').read_text().removesuffix('\n')]]
        add(f'{format}-legitimate', format, body, golden, '§4.5 independently committed golden conversion')
        add(f'{format}-truncated', format, body[:16], 'malformed', '§4.3/4.5 invalid container/parser input')
        magic = b'%PDF-' if format == 'pdf' else bytes.fromhex('d0cf11e0a1b11ae1') if format == 'xls' else b'PK\3\4'
        add(f'{format}-random-magic', format, magic + rng.randbytes(4096), 'malformed', '§4.3/4.5 invalid bytes under recognised magic')
        requested = 'odt' if format != 'odt' else 'pdf'
        add(f'{format}-mismatch', requested, body, 'unsupported_content', '§4.3 requested format must equal sniffed format', f'pretends.{requested}')
        if format in ('pdf', 'xls'):
            continue
        original = parts(body)
        add(f'{format}-zip-declared-size', format, directory_patch(body, 24, 256 * 1024 * 1024 + 1), 'malformed', '§4.4 Σ declared uncompressed ≤256MiB')
        add(f'{format}-zip-lying-size', format, directory_patch(body, 24, 0), 'malformed', '§4.4 lying ZIP sizes before parser')
        add(f'{format}-zip-lying-compressed-size', format, directory_patch(body, 20, 0x7fffffff), 'malformed', '§4.4 overlapping ZIP entry extent')
        bomb = {**original, 'bomb.bin': b'A' * (1024 * 1024 + 1)}
        add(f'{format}-zip-ratio', format, archive(bomb, ZIP_DEFLATED), 'malformed', '§4.4 entry >1MiB ratio ≤100:1')
        # Actual expansion is >64MiB, but the declaration evades the >1MiB ratio
        # threshold. ZIP's truncation/CRC and strict XML gate must fail closed.
        lying = archive({'hostile.xml': b'<root>' + b'A' * (64 * 1024 * 1024) + b'</root>', **original}, ZIP_DEFLATED)
        add(f'{format}-zip-lying-bomb', format, directory_patch(lying, 24, 800 * 1024), 'malformed', '§4.4 actual ZIP bomb with lying ≤1MiB declaration; strict XML/CRC check')
        encrypted = bytearray(directory_patch(body, 8, 1, size=2))
        struct.pack_into('<H', encrypted, 6, 1)
        add(f'{format}-zip-encrypted-entry', format, bytes(encrypted), 'malformed', '§4.4 no encrypted ZIP entries')
        crowded = {**original, **{f'empty/{i}': b'' for i in range(10001)}}
        add(f'{format}-zip-entry-count', format, archive(crowded), 'malformed', '§4.4 ≤10000 entries')
        for index, path in enumerate(('../escape', '/absolute', 'back\\slash')):
            add(f'{format}-traversal-{index}', format, archive({**original, path: b'x'}), 'malformed', '§4.4 no .., leading / or backslash')
        # Two central-directory records refer to exactly the same local entry.
        end = body.rfind(b'PK\5\6')
        central_offset = struct.unpack_from('<I', body, end + 16)[0]
        central_size = struct.unpack_from('<I', body, end + 12)[0]
        first_length = 46 + sum(struct.unpack_from('<HHH', body, central_offset + 28))
        duplicate = body[central_offset:central_offset + first_length]
        trailer = bytearray(body[end:])
        count = struct.unpack_from('<H', trailer, 8)[0] + 1
        struct.pack_into('<HHI', trailer, 8, count, count, central_size + len(duplicate))
        add(f'{format}-zip-identical-alias', format, body[:end] + duplicate + trailer, golden, '§4.4 identical central alias: same bytes, exact original conversion permitted by14')
        size = struct.unpack_from('<I', body, central_offset + 20)[0]
        add(f'{format}-zip-partial-overlap', format, directory_patch(body, 20, size + 1), 'malformed', '§4.4 compressed extent overlaps next local entry header')
        attacks = {
            'dtd': b'<!DOCTYPE root><root/>',
            'billion-laughs': ('<!DOCTYPE root [' + '<!ENTITY e0 "ha">' + ''.join(f'<!ENTITY e{i} "' + f'&e{i-1};' * 10 + '">' for i in range(1, 10)) + ']><root>&e9;</root>').encode(),
            'xxe-file': b'<!DOCTYPE root [<!ENTITY e SYSTEM "file:///etc/passwd">]><root>&e;</root>',
            'xxe-url': b'<!DOCTYPE root [<!ENTITY e SYSTEM "http://198.51.100.1:9/secret">]><root>&e;</root>',
        }
        for attack, xml in attacks.items():
            add(f'{format}-{attack}', format, archive({**original, 'hostile-part': xml}), 'malformed', '§4.4 no DTD/entities/external XML resources; even undeclared XML parts')

    # PDF page trees and xref navigation are PDFium's responsibility under §4.2 ceilings.
    body, _ = pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 2147483647 /Kids [] >>'])
    add('pdf-huge-page-count', 'pdf', body, 'malformed', '§4.2/4.5 PDFium rejects invalid huge page count on open')
    depth = 10000
    objects = ['<< /Type /Catalog /Pages 2 0 R >>'] + [f'<< /Type /Pages /Count 1 /Kids [{i + 1} 0 R] >>' for i in range(2, depth + 2)] + ['<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>']
    body, _ = pdf(objects)
    add('pdf-deep-page-tree', 'pdf', body, 'crashed', '§4.2 escaping PDFium page-load exception after open; supervisor survives')
    body, xref = pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 0 /Kids [] >>'])
    body = body.replace(b'/Root 1 0 R >>', f'/Root 1 0 R /Prev {xref} >>'.encode())
    add('pdf-xref-cycle', 'pdf', body, 'malformed', '§4.2/4.5 PDFium rejects cyclic cross-reference file on open')

    cfb = FIXTURES['xls'].read_bytes()
    sector_size = 1 << struct.unpack_from('<H', cfb, 30)[0]
    fat_sector = struct.unpack_from('<I', cfb, 76)[0]
    offset = (fat_sector + 1) * sector_size
    mutated = bytearray(cfb)
    struct.pack_into('<II', mutated, offset, 1, 0)
    add('xls-fat-two-cycle', 'xls', bytes(mutated), 'malformed', '§4.3 CFB DEFECT_INCORRECT / §4.2 FAT cycle bounded')
    mutated = bytearray(cfb)
    struct.pack_into('<II', mutated, 68, 0, 2)
    struct.pack_into('<I', mutated, sector_size * 2 - 4, 0)
    add('xls-difat-cycle', 'xls', bytes(mutated), 'malformed', '§4.3 CFB DEFECT_INCORRECT / §4.2 DIFAT cycle bounded')
    directory_sector = struct.unpack_from('<I', cfb, 48)[0]
    mutated = bytearray(cfb)
    directory_offset = (directory_sector + 1) * sector_size
    for entry in range(directory_offset, directory_offset + sector_size, 128):
        if mutated[entry + 66] == 2:
            struct.pack_into('<Q', mutated, entry + 120, 0x7fffffff)
    add('xls-huge-stream-declaration', 'xls', bytes(mutated), 'malformed', '§4.3 invalid declared CFB streams / §4.2 memory ceiling')

    original = parts(FIXTURES['xlsx'].read_bytes())
    opening = b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
    closing = b'</sheetData></worksheet>'
    for label, xml, csv in (
        ('million-rows', opening + b'<row><c><v>1</v></c></row>' * 1000000 + closing, b'1\r\n' * 1000000),
        ('16384-columns', opening + b'<row>' + b'<c><v>1</v></c>' * 16384 + b'</row>' + closing, b','.join([b'1'] * 16384) + b'\r\n'),
    ):
        expected = {'artifacts': [{'key': '7', 'title': 'Data', 'extension': 'csv', 'bytes': len(csv), 'sha256': hashlib.sha256(csv).hexdigest()}, {'key': '2', 'title': 'Empty', 'extension': 'csv', 'bytes': 0, 'sha256': hashlib.sha256(b'').hexdigest()}]}
        add(f'xlsx-{label}', 'xlsx', archive({**original, 'xl/worksheets/sheet1.xml': xml}), expected, '§4.2/4.5 large legitimate sheet ≤32MiB; exact CSV or explicit resource refusal')
    add('odt-output-over64mib', 'odt', (PACKAGE / 'fixtures/documents/output-too-large.odt').read_bytes(), 'output_too_large', '§4.5 total UTF8 output >64MiB refused without truncation')
    manifest = {'normal': normal, 'cases': cases}
    (directory / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(json.dumps({'directory': str(directory), 'cases': len(cases), 'largest_input': max((directory / case['path']).stat().st_size for case in cases)}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    generate(parser.parse_args().directory)
