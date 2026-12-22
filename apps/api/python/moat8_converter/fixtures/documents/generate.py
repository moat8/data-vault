"""Purpose-made document fixtures; run with the converter image's installed libraries."""
from pathlib import Path
import hashlib
import struct
import zipfile

ROOT = Path(__file__).parent


def pdf(name, pages, encrypted=False):
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
    # Blank pages carry a raster rectangle: no text layer and no OCR output.
    objects.append(b'<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>\nstream\n\x80\x80\x80\nendstream')
    kids = []
    for text in pages:
        page = len(objects) + 1
        kids.append(f'{page} 0 R')
        stream = f'BT /F1 12 Tf 72 720 Td ({text}) Tj ET'.encode() if text else b'q 300 0 0 400 72 200 cm /Im1 Do Q'
        objects.extend([f'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> /XObject << /Im1 4 0 R >> >> /Contents {page+1} 0 R >>'.encode(), b'<< /Length ' + str(len(stream)).encode() + b' >>\nstream\n' + stream + b'\nendstream'])
    objects[1] = f'<< /Type /Pages /Kids [{" ".join(kids)}] /Count {len(pages)} >>'.encode()
    trailer = ''
    if encrypted:
        # Standard PDF revision 2, a real nonempty password and encrypted streams.
        padding = bytes.fromhex('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a')
        def padded(password):
            return (password + padding)[:32]
        def rc4(key, data):
            state, j = list(range(256)), 0
            for i in range(256):
                j = (j + state[i] + key[i % len(key)]) % 256
                state[i], state[j] = state[j], state[i]
            result, i, j = bytearray(), 0, 0
            for value in data:
                i = (i + 1) % 256
                j = (j + state[i]) % 256
                state[i], state[j] = state[j], state[i]
                result.append(value ^ state[(state[i] + state[j]) % 256])
            return bytes(result)
        identifier = hashlib.md5(b'moat8 synthetic encrypted PDF').digest()
        owner = rc4(hashlib.md5(padded(b'owner')).digest()[:5], padded(b'secret'))
        key = hashlib.md5(padded(b'secret') + owner + struct.pack('<i', -4) + identifier).digest()[:5]
        user = rc4(key, padding)
        objects.append(f'<< /Filter /Standard /V 1 /R 2 /O <{owner.hex()}> /U <{user.hex()}> /P -4 >>'.encode())
        trailer = f' /Encrypt {len(objects)} 0 R /ID [<{identifier.hex()}> <{identifier.hex()}>]'
        for index, obj in enumerate(objects, 1):
            if b'\nstream\n' in obj:
                prefix, stream = obj.split(b'\nstream\n', 1)
                stream, suffix = stream.rsplit(b'\nendstream', 1)
                object_key = hashlib.md5(key + index.to_bytes(3, 'little') + bytes(2)).digest()[:10]
                objects[index - 1] = prefix + b'\nstream\n' + rc4(object_key, stream) + b'\nendstream' + suffix
    output = bytearray(b'%PDF-1.4\n')
    offsets = [0]
    for index, obj in enumerate(objects, 1):
        offsets.append(len(output))
        output.extend(f'{index} 0 obj\n'.encode() + obj + b'\nendobj\n')
    start = len(output)
    output.extend(f'xref\n0 {len(offsets)}\n0000000000 65535 f \n'.encode())
    for offset in offsets[1:]:
        output.extend(f'{offset:010} 00000 n \n'.encode())
    output.extend(f'trailer\n<< /Size {len(offsets)} /Root 1 0 R{trailer} >>\nstartxref\n{start}\n%%EOF\n'.encode())
    (ROOT / name).write_bytes(output)


def docx(name, content):
    with zipfile.ZipFile(ROOT / name, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        archive.writestr('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        archive.writestr('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+content+'</w:body></w:document>')
        archive.writestr('word/_rels/document.xml.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="file:///etc/passwd" TargetMode="External"/></Relationships>')
        archive.writestr('word/styles.xml', '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>')


def pptx(name, populated=True):
    from pptx import Presentation
    from pptx.util import Inches
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[1 if populated else 6])
    if populated:
        # A real title placeholder and nested group, tables, notes, and a hidden slide.
        slide.shapes.title.text = 'Pitch'
        slide.placeholders[1].text = 'First line\nSecond line'
        group = slide.shapes.add_group_shape()
        group.shapes.add_textbox(Inches(1), Inches(3), Inches(3), Inches(1)).text = 'Grouped text'
        table = slide.shapes.add_table(2, 2, Inches(1), Inches(4), Inches(4), Inches(1)).table
        for row, values in enumerate([['Item', 'Value'], ['A|B', '42']]):
            for column, value in enumerate(values):
                table.cell(row, column).text = value
        slide.notes_slide.notes_text_frame.text = 'Speaker note'
        hidden = presentation.slides.add_slide(presentation.slide_layouts[6])
        hidden._element.set('show', '0')
        hidden.shapes.add_textbox(Inches(1), Inches(1), Inches(3), Inches(1)).text = 'Hidden content'
    presentation.save(ROOT / name)


def odf(name, mime, content):
    with zipfile.ZipFile(ROOT / name, 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('mimetype', mime)
        archive.writestr('content.xml', '<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" xmlns:presentation="urn:oasis:names:tc:opendocument:xmlns:presentation:1.0"><office:body>'+content+'</office:body></office:document-content>')


def encrypted_docx():
    # Synthetic CFB directory with the two encryption streams; no provider/user data.
    end, free = 0xfffffffe, 0xffffffff
    header = bytearray(512)
    header[:8] = bytes.fromhex('d0cf11e0a1b11ae1')
    struct.pack_into('<HHHHH', header, 24, 0x3e, 3, 0xfffe, 9, 6)
    struct.pack_into('<IIIIIIIII', header, 40, 0, 1, 1, 0, 4096, end, 0, end, 0)
    struct.pack_into('<109I', header, 76, 0, *([free] * 108))
    fat = [0xfffffffd, end] + [free] * 126
    directory = bytearray(512)
    for index, name in enumerate(['Root Entry', 'EncryptionInfo', 'EncryptedPackage']):
        offset = index * 128
        encoded = (name + '\0').encode('utf-16-le')
        directory[offset:offset + len(encoded)] = encoded
        struct.pack_into('<HBBIII', directory, offset + 64, len(encoded), 5 if index == 0 else 2, 1, free, 2 if index == 1 else free, 1 if index == 0 else free)
        start = 2 + (index - 1) * 8 if index else end
        struct.pack_into('<IQ', directory, offset + 116, start, 4096 if index else 0)
        if index:
            for sector in range(start, start + 8):
                fat[sector] = sector + 1 if sector < start + 7 else end
    (ROOT / 'encrypted.docx').write_bytes(bytes(header) + struct.pack('<128I', *fat) + bytes(directory) + bytes(8192))


if __name__ == '__main__':
    pdf('text.pdf', ['First page', 'Second page'])
    pdf('scanned.pdf', ['', ''])
    pdf('whitespace.pdf', ['   '])
    pdf('half-scanned.pdf', ['First page', ''])
    pdf('encrypted.pdf', [''], encrypted=True)

    docx('report.docx', '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p><w:p><w:r><w:t>Alpha </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r><w:r><w:t>.</w:t></w:r></w:p><w:p><w:r><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml"><v:imagedata xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="rImg"/></v:shape></w:pict></w:r></w:p>')
    docx('empty.docx', '<w:p/>')

    pptx('pitch.pptx')
    pptx('empty.pptx', populated=False)

    odf('report.odt', 'application/vnd.oasis.opendocument.text', '<office:text><text:h text:outline-level="2">Report</text:h><text:p>Alpha<text:s text:c="2"/>beta<text:tab/>gamma<text:line-break/>delta.</text:p><text:list><text:list-item><text:p>One</text:p></text:list-item><text:list-item><text:p>Two</text:p></text:list-item></text:list><table:table><table:table-row><table:table-cell><text:p>Item</text:p></table:table-cell><table:table-cell><text:p>Value</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>A|B</text:p></table:table-cell><table:table-cell><text:p>42</text:p></table:table-cell></table:table-row></table:table><draw:frame><draw:image><office:binary-data>DROP IMAGE</office:binary-data></draw:image></draw:frame></office:text>')
    odf('pitch.odp', 'application/vnd.oasis.opendocument.presentation', '<office:presentation><draw:page draw:name="Intro"><draw:frame><draw:text-box><text:p>First slide</text:p></draw:text-box></draw:frame><presentation:notes><text:p>Speaker note</text:p></presentation:notes></draw:page><draw:page draw:name="page2"><draw:frame><draw:text-box><text:p>Second slide</text:p></draw:text-box></draw:frame></draw:page></office:presentation>')
    odf('empty.odt', 'application/vnd.oasis.opendocument.text', '<office:text><text:p/></office:text>')
    odf('empty.odp', 'application/vnd.oasis.opendocument.presentation', '<office:presentation><draw:page draw:name="page1"/></office:presentation>')

    encrypted_docx()
    odf('output-too-large.odt', 'application/vnd.oasis.opendocument.text', '<office:text><text:p>A<text:s text:c="33554428"/>B</text:p><text:p>界<text:s text:c="33554429"/>D</text:p></office:text>')
    odf('dtd.odt', 'application/vnd.oasis.opendocument.text', '<office:text><text:p>safe</text:p></office:text>')
    with zipfile.ZipFile(ROOT / 'dtd.odt') as original:
        xml = original.read('content.xml')
    with zipfile.ZipFile(ROOT / 'dtd.odt', 'w', zipfile.ZIP_DEFLATED) as archive:
        archive.writestr('mimetype', 'application/vnd.oasis.opendocument.text')
        archive.writestr('content.xml', b'<!DOCTYPE office:document-content [<!ENTITY secret SYSTEM "file:///etc/passwd">]>' + xml.replace(b'>safe<', b'>&secret;<'))
