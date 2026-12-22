"""One bounded CSV artifact per worksheet; keys and readable titles are independent."""
import csv
import io
from datetime import date, datetime, time
from zipfile import ZipFile

import openpyxl
import xlrd
from defusedxml import ElementTree
from python_calamine import CalamineWorkbook

from .protocol import OUTPUT_LIMIT, Refused
from .sniff import checked_zip


def _cell(value):
    if value is None:
        return ''
    if isinstance(value, bool):
        return 'TRUE' if value else 'FALSE'
    if isinstance(value, (datetime, date, time)):
        return value.isoformat()
    return str(value)


def _csv(rows, limit):
    kept, width, cell_bytes = [], 0, 0
    for values in rows:
        row = [_cell(value) for value in values]
        while row and row[-1] == '':
            row.pop()
        cell_bytes += sum(len(cell.encode('utf-8')) for cell in row)
        if cell_bytes > limit:
            raise Refused('output_too_large')
        width = max(width, len(row))
        kept.append(row)
    while kept and not kept[-1]:
        kept.pop()
    output = io.StringIO(newline='')
    line = io.StringIO(newline='')
    writer = csv.writer(line)
    total = 0
    for row in kept:
        line.seek(0)
        line.truncate()
        writer.writerow(row + [''] * (width - len(row)))
        text = line.getvalue()
        total += len(text.encode('utf-8'))
        if total > limit:
            raise Refused('output_too_large')
        output.write(text)
    return output.getvalue()


def _xlsx(body):
    with ZipFile(io.BytesIO(body)) as archive:
        xml = ElementTree.fromstring(archive.read('xl/workbook.xml'), forbid_dtd=True)
    keys = {sheet.attrib['name']: sheet.attrib['sheetId'] for sheet in xml.findall('{*}sheets/{*}sheet')}
    book = openpyxl.load_workbook(io.BytesIO(body), read_only=True, data_only=True, keep_links=False)
    try:
        for sheet in book.worksheets:
            yield keys[sheet.title], sheet.title, sheet.iter_rows(values_only=True)
    finally:
        book.close()


def _xls(body):
    book = xlrd.open_workbook(file_contents=body, on_demand=True)
    try:
        for sheet in book.sheets():
            def rows(sheet=sheet):
                for index in range(sheet.nrows):
                    yield [xlrd.xldate_as_datetime(cell.value, book.datemode) if cell.ctype == xlrd.XL_CELL_DATE
                           else bool(cell.value) if cell.ctype == xlrd.XL_CELL_BOOLEAN
                           else cell.value for cell in sheet.row(index)]
            yield sheet.name, sheet.name, rows()
    finally:
        book.release_resources()


def _ods(body):
    with CalamineWorkbook.from_filelike(io.BytesIO(body)) as book:
        for name in book.sheet_names:
            yield name, name, book.get_sheet_by_name(name).to_python(skip_empty_area=False)


def convert(format, body):
    readers = {'xlsx': _xlsx, 'xls': _xls, 'ods': _ods}
    if format not in readers:
        raise Refused('unsupported_content')
    artifacts, total = [], 0
    try:
        if format != 'xls':
            with checked_zip(body):
                pass
        for key, title, rows in readers[format](body):
            if len(artifacts) >= 1024 or len(key.encode('utf-8')) > 1024 or len(title.encode('utf-8')) > 1024:
                raise Refused('output_too_large')
            text = _csv(rows, OUTPUT_LIMIT - total)
            total += len(text.encode('utf-8'))
            artifacts.append((key, title, 'csv', text))
    except Refused:
        raise
    except MemoryError:
        raise
    except xlrd.XLRDError as error:
        raise Refused('encrypted' if 'encrypt' in str(error).lower() else 'malformed') from error
    except Exception as error:
        raise Refused('malformed') from error
    if not total:
        raise Refused('no_text')
    return artifacts
