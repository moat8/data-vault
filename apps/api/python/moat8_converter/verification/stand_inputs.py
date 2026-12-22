"""Generate referenced image/text PDF/PPTX and numeric XLSX, without padding blobs.

Run with the locked converter image's existing Pillow/python-pptx libraries.
"""
import argparse
import hashlib
from io import BytesIO
import json
from pathlib import Path
import random

from PIL import Image
from pptx import Presentation
from pptx.util import Inches
from moat8_converter.corpus.generate import archive, parts, FIXTURES, generate as generate_corpus


def generate(directory, include_corpus=False):
    directory.mkdir(parents=True, exist_ok=True)
    generate_corpus(directory)
    manifest = json.loads((directory / 'manifest.json').read_text())
    if not include_corpus:
        manifest['cases'] = []
    rng = random.Random(170025)
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    kids = []
    presentation = Presentation()
    for number in range(32):
        pixels = rng.randbytes(1024 * 256 * 3)
        image = BytesIO()
        Image.frombytes('RGB', (1024, 256), pixels).save(image, format='PNG')
        slide = presentation.slides.add_slide(presentation.slide_layouts[5])
        slide.shapes.title.text = f'Stand17 slide {number:02}'
        slide.shapes.add_picture(image, Inches(1), Inches(2), width=Inches(8))
        text = f'Stand17 page {number:02}'
        stream = f'BT /F1 12 Tf 72 720 Td ({text}) Tj ET\nq 512 0 0 128 50 450 cm /Im1 Do Q'.encode()
        page = len(objects) + 1
        kids.append(f'{page} 0 R')
        objects.extend([
            f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 {page + 2} 0 R >> >> /Contents {page + 1} 0 R >>'.encode(),
            f'<< /Length {len(stream)} >>\nstream\n'.encode() + stream + b'\nendstream',
            f'<< /Type /XObject /Subtype /Image /Width 1024 /Height 256 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {len(pixels)} >>\nstream\n'.encode() + pixels + b'\nendstream',
        ])
    objects[1] = f'<< /Type /Pages /Kids [{" ".join(kids)}] /Count {len(kids)} >>'.encode()
    output = bytearray(b'%PDF-1.7\n')
    offsets = [0]
    for number, value in enumerate(objects, 1):
        offsets.append(len(output))
        output.extend(f'{number} 0 obj\n'.encode() + value + b'\nendobj\n')
    xref = len(output)
    output.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
    output.extend(b''.join(f'{offset:010d} 00000 n \n'.encode() for offset in offsets[1:]))
    output.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n'.encode())
    (directory / 'stand-images.pdf').write_bytes(output)
    presentation.save(directory / 'stand-images.pptx')
    workbook = parts(FIXTURES['xlsx'].read_bytes())
    row = b'<row>' + b''.join(f'<c><v>{1000000 + column}</v></c>'.encode() for column in range(10)) + b'</row>'
    workbook['xl/worksheets/sheet1.xml'] = b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + row * 100000 + b'</sheetData></worksheet>'
    (directory / 'stand-table.xlsx').write_bytes(archive(workbook))
    metadata = []
    for name in ('stand-images.pdf', 'stand-images.pptx', 'stand-table.xlsx'):
        body = (directory / name).read_bytes()
        assert 20 * 1024 * 1024 <= len(body) <= 30 * 1024 * 1024, (name, len(body))
        metadata.append(dict(path=name, bytes=len(body), sha256=hashlib.sha256(body).hexdigest()))
    csv = (','.join(str(1000000 + column) for column in range(10)) + '\r\n').encode() * 100000
    expected = [
        [['', '', 'md', '\n\n'.join(f'Stand17 page {number:02}' for number in range(32))]],
        [['', '', 'md', '\n\n'.join(f'## Slide {number + 1}: Stand17 slide {number:02}' for number in range(32))]],
        {'artifacts': [dict(key='7', title='Data', extension='csv', bytes=len(csv), sha256=hashlib.sha256(csv).hexdigest()), dict(key='2', title='Empty', extension='csv', bytes=0, sha256=hashlib.sha256(b'').hexdigest())]},
    ]
    for item, golden in zip(metadata, expected, strict=True):
        name = item['path']
        manifest['cases'].append(dict(id=name, format=name.rsplit('.', 1)[1], name=name, path=name, sha256=item['sha256'], expected=golden, rule='issue17 representative legitimate 20–30MiB input', deadline=31))
    (directory / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    (directory / 'stand-inputs.json').write_text(json.dumps(metadata, indent=2) + '\n')
    print(json.dumps(metadata))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('directory', type=Path)
    parser.add_argument('--include-corpus', action='store_true', help='include all 138 hostile corpus cases in the client manifest')
    args = parser.parse_args()
    generate(args.directory, args.include_corpus)
