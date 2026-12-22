"""Fixture-only tooling: openpyxl and xlwt (xlwt is not a runtime dependency)."""
from pathlib import Path
from datetime import datetime, date, time
from io import BytesIO
from zipfile import ZipFile, ZIP_DEFLATED
import openpyxl
import xlwt

ROOT = Path(__file__).parent
wb = openpyxl.Workbook()
sheet = wb.active
sheet.title = 'Data'
sheet.append(['name', 'value', 'flag', 'when', 'cached', 'uncached', None])
sheet.append(['a,b', 42, True, datetime(2026, 1, 2, 3, 4, 5), '=3+4', '=5+6', None])
sheet.append(['say "hi"', 1.5, False, date(2026, 1, 3), None, None])
sheet.append([None, None, None, time(4, 5, 6)])
sheet['J8'] = None
wb.create_sheet('Empty').sheet_state = 'hidden'
chart = openpyxl.chart.BarChart()
chart.add_data(openpyxl.chart.Reference(sheet, min_col=2, min_row=1, max_row=3), titles_from_data=True)
wb.create_chartsheet('Chart').add_chart(chart)
output = BytesIO()
wb.save(output)
with ZipFile(BytesIO(output.getvalue())) as source, ZipFile(ROOT / 'cells.xlsx', 'w', ZIP_DEFLATED) as target:
    for info in source.infolist():
        body = source.read(info.filename)
        if info.filename == 'xl/workbook.xml':
            body = body.replace(b'sheetId="1"', b'sheetId="7"')
        if info.filename == 'xl/worksheets/sheet1.xml':
            body = body.replace(b'<f>3+4</f><v></v>', b'<f>3+4</f><v>7</v>')
        target.writestr(info, body)
wb = xlwt.Workbook()
sheet = wb.add_sheet('Data')
for i, row in enumerate([['name', 'value', 'flag', 'when'], ['a,b', 42, True, datetime(2026, 1, 2, 3, 4, 5)], ['say "hi"', 1.5, False, datetime(2026, 1, 3)]]):
    for j, value in enumerate(row):
        sheet.write(i, j, value, xlwt.easyxf(num_format_str='YYYY-MM-DD hh:mm:ss') if isinstance(value, datetime) else xlwt.Style.default_style)
wb.add_sheet('Empty')
wb.save(str(ROOT / 'cells.xls'))
xml = '''<?xml version="1.0"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.2"><office:body><office:spreadsheet><table:table table:name="Data"><table:table-row><table:table-cell office:value-type="string"><text:p>name</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>value</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>a,b</text:p></table:table-cell><table:table-cell office:value-type="float" office:value="42"/></table:table-row><table:table-row><table:table-cell office:value-type="string"><text:p>say "hi"</text:p></table:table-cell><table:table-cell office:value-type="boolean" office:boolean-value="true"/></table:table-row><table:table-row><table:table-cell table:number-columns-repeated="2"/></table:table-row></table:table><table:table table:name="Empty"/></office:spreadsheet></office:body></office:document-content>'''
with ZipFile(ROOT / 'cells.ods', 'w') as target:
    target.writestr('mimetype', 'application/vnd.oasis.opendocument.spreadsheet')
    target.writestr('META-INF/manifest.xml', '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
    target.writestr('content.xml', xml)
wb = openpyxl.Workbook()
wb.save(ROOT / 'empty.xlsx')
wb = xlwt.Workbook()
wb.add_sheet('Empty')
wb.save(str(ROOT / 'empty.xls'))
with ZipFile(ROOT / 'empty.ods', 'w') as target:
    target.writestr('mimetype', 'application/vnd.oasis.opendocument.spreadsheet')
    target.writestr('META-INF/manifest.xml', '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry manifest:full-path="/" manifest:media-type="application/vnd.oasis.opendocument.spreadsheet"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/></manifest:manifest>')
    target.writestr('content.xml', xml[:xml.index('<table:table table:name="Data">')] + '<table:table table:name="Empty"/>' + xml[xml.index('</office:spreadsheet>'):])
import olefile
(ROOT / 'encrypted.xls').write_bytes((ROOT / 'cells.xls').read_bytes())
with olefile.OleFileIO(str(ROOT / 'encrypted.xls'), write_mode=True) as compound:
    body = compound.openstream('Workbook').read()
    offset = 4 + int.from_bytes(body[2:4], 'little')
    body = body[:offset] + b'\x2f\0\x02\0\0\0' + body[offset:-6]
    compound.write_stream('Workbook', body)
