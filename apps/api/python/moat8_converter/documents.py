"""Document readers. Parser libraries are warmed by the supervisor, before fork."""
import io
from contextlib import closing

from .protocol import OUTPUT_LIMIT, Refused
from .sniff import checked_zip


def joined(parts, separator='\n\n'):
    output, size = [], 0
    for part in parts:
        size += len(part.encode('utf-8')) + (len(separator.encode('utf-8')) if output else 0)
        if size > OUTPUT_LIMIT:
            raise Refused('output_too_large')
        output.append(part)
    return separator.join(output)


def pdf_text(body, *, require_ocr=False):
    import pypdfium2 as pdfium
    try:
        document = pdfium.PdfDocument(body)
    except pdfium.PdfiumError as error:
        raise Refused('encrypted' if error.err_code == pdfium.raw.FPDF_ERR_PASSWORD else 'malformed') from None
    has_text = False
    def pages():
        nonlocal has_text
        for index in range(len(document)):
            with closing(document[index]) as page, closing(page.get_textpage()) as text:
                value = text.get_text_range().replace('\r\n', '\n') if text.count_chars() else ''
                if require_ocr and not value.strip():
                    raise Refused('ocr_required')
                if text.count_chars():
                    has_text = True
                    yield value
                else:
                    yield f'<!-- page {index + 1}: no text -->'
    with document:
        result = joined(pages())
    if not has_text:
        raise Refused('no_text')
    return result


def docx_text(body):
    import mammoth
    from markdownify import markdownify
    html = mammoth.convert_to_html(io.BytesIO(body), convert_image=lambda image: [], external_file_access=False).value
    result = joined([markdownify(html, heading_style='ATX', strip=['img']).strip()])
    if not result:
        raise Refused('no_text')
    return result


def table_text(rows):
    def cell(value):
        return value.replace('\\', '\\\\').replace('|', '\\|').replace('\r\n', '\n').replace('\n', '<br>')
    rows = iter(rows)
    first = next(rows, None)
    if first is None:
        return ''
    def lines():
        yield '| ' + ' | '.join(cell(value) for value in first) + ' |'
        yield '| ' + ' | '.join('---' for _ in first) + ' |'
        for row in rows:
            yield '| ' + ' | '.join(cell(value) for value in row) + ' |'
    return joined(lines(), '\n')


def pptx_text(body):
    from pptx import Presentation
    from pptx.enum.shapes import MSO_SHAPE_TYPE
    presentation = Presentation(io.BytesIO(body))
    has_text = False
    def shapes_text(shapes, title):
        for shape in shapes:
            if shape == title:
                continue
            if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                yield from shapes_text(shape.shapes, title)
            elif shape.has_table:
                rows = [[cell.text for cell in row.cells] for row in shape.table.rows]
                if any(value.strip() for row in rows for value in row):
                    yield table_text(rows)
            elif shape.has_text_frame:
                text = '\n'.join(paragraph.text for paragraph in shape.text_frame.paragraphs).strip()
                if text:
                    yield text
    def slides():
        nonlocal has_text
        for number, slide in enumerate(presentation.slides, 1):
            title = slide.shapes.title
            title_text = title.text.strip() if title is not None else ''
            has_text = has_text or bool(title_text)
            yield f'## Slide {number}' + (f': {title_text}' if title_text else '')
            for part in shapes_text(slide.shapes, title):
                has_text = True
                yield part
            if slide.has_notes_slide:
                notes = slide.notes_slide.notes_text_frame
                text = notes.text.strip() if notes is not None else ''
                if text:
                    has_text = True
                    yield '### Notes'
                    yield text
    result = joined(slides())
    if not has_text:
        raise Refused('no_text')
    return result


TEXT = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0'
TABLE = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0'
DRAW = 'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0'
PRESENTATION = 'urn:oasis:names:tc:opendocument:xmlns:presentation:1.0'


def odf_text(format, body):
    from defusedxml import ElementTree
    from defusedxml.common import DefusedXmlException
    from .sniff import checked_zip
    with checked_zip(body) as archive:
        try:
            root = ElementTree.fromstring(archive.read('content.xml'), forbid_dtd=True)
        except (ElementTree.ParseError, DefusedXmlException, KeyError):
            raise Refused('malformed') from None
    has_text = False
    ignored = {f'{{{DRAW}}}image', f'{{{DRAW}}}object', f'{{{DRAW}}}object-ole'}
    def text_of(node):
        def pieces():
            if node.tag in ignored:
                return
            if node.tag == f'{{{TEXT}}}s':
                count = int(node.attrib.get(f'{{{TEXT}}}c', '1'))
                if count < 0 or count > OUTPUT_LIMIT:
                    raise Refused('output_too_large')
                yield ' ' * count
            elif node.tag == f'{{{TEXT}}}tab':
                yield '\t'
            elif node.tag == f'{{{TEXT}}}line-break':
                yield '\n'
            else:
                if node.text:
                    yield node.text
                for child in node:
                    yield text_of(child)
                    if child.tail:
                        yield child.tail
        return joined(pieces(), '')
    def blocks(node):
        nonlocal has_text
        if node.tag in ignored:
            return
        if node.tag in (f'{{{TEXT}}}p', f'{{{TEXT}}}h'):
            text = text_of(node).strip()
            if text:
                has_text = True
                if node.tag == f'{{{TEXT}}}h':
                    level = int(node.attrib.get(f'{{{TEXT}}}outline-level', '1'))
                    if level < 1 or level > OUTPUT_LIMIT:
                        raise Refused('output_too_large')
                    text = '#' * level + ' ' + text
                yield text
        elif node.tag == f'{{{TEXT}}}list-item':
            for child in node:
                for part in blocks(child):
                    yield '- ' + part if child.tag == f'{{{TEXT}}}p' else part
        elif node.tag == f'{{{TABLE}}}table':
            def rows():
                nonlocal has_text
                for row in node.iter(f'{{{TABLE}}}table-row'):
                    values = [text_of(cell).strip() for cell in row if cell.tag in (f'{{{TABLE}}}table-cell', f'{{{TABLE}}}covered-table-cell')]
                    has_text = has_text or any(values)
                    if values:
                        yield values
            rendered = table_text(rows())
            if rendered:
                yield rendered
        else:
            if node.text and node.text.strip():
                has_text = True
                yield node.text.strip()
            for child in node:
                yield from blocks(child)
                if child.tail and child.tail.strip():
                    has_text = True
                    yield child.tail.strip()
    def slides():
        for number, page in enumerate(root.iter(f'{{{DRAW}}}page'), 1):
            name = page.attrib.get(f'{{{DRAW}}}name', '')
            yield f'## Slide {number}' + (f': {name}' if name and name != f'page{number}' else '')
            for child in page:
                if child.tag == f'{{{PRESENTATION}}}notes':
                    notes = joined(blocks(child))
                    if notes:
                        yield '### Notes'
                        yield notes
                else:
                    yield from blocks(child)
    result = joined(slides() if format == 'odp' else blocks(root))
    if not has_text:
        raise Refused('no_text')
    return result


def convert(format, body):
    if format == 'pdf_ocr_probe':
        return [('', '', 'md', pdf_text(body, require_ocr=True))]
    readers = {'pdf': pdf_text, 'docx': docx_text, 'pptx': pptx_text, 'odt': lambda body: odf_text('odt', body), 'odp': lambda body: odf_text('odp', body)}
    if format not in readers:
        raise Refused('unsupported_content')
    if format != 'pdf':
        with checked_zip(body):
            pass
    result = readers[format](body)
    return [('', '', 'md', result)]
