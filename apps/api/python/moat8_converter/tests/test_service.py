import unittest
from moat8_converter.protocol import decode_answer, encode_answer, Refused


class Frames(unittest.TestCase):
    def test_book_title_is_separate_from_stable_key(self):
        self.assertEqual(decode_answer(encode_answer([('7', 'Бюджет', 'csv', '42\r\n')])), [('7', 'Бюджет', 'csv', '42\r\n')])

    def test_artifact_frame_preserves_utf8(self):
        self.assertEqual(decode_answer(encode_answer([('', '', 'md', 'Привет')])), [('', '', 'md', 'Привет')])

class Sniffing(unittest.TestCase):
    def test_main_part_content_type_uses_override_before_default(self):
        import io
        import zipfile
        from moat8_converter.sniff import sniff, OOXML
        for mime, format in OOXML.items():
            macro = {'docx': 'application/vnd.ms-word.document.macroEnabled.main+xml', 'pptx': 'application/vnd.ms-powerpoint.presentation.macroEnabled.main+xml', 'xlsx': 'application/vnd.ms-excel.sheet.macroEnabled.main+xml'}[format]
            for override in (None, mime, 'application/octet-stream', macro):
                with self.subTest(format=format, override=override):
                    output = io.BytesIO()
                    declarations = '<Default Extension="XML" ContentType="' + mime + '"/>'
                    if override:
                        declarations += '<Override PartName="/custom/main.xml" ContentType="' + override + '"/>'
                    with zipfile.ZipFile(output, 'w') as archive:
                        archive.writestr('custom/main.xml', '<main/>')
                        archive.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' + declarations + '</Types>')
                        archive.writestr('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/main.xml"/></Relationships>')
                    if override not in (None, mime):
                        with self.assertRaises(Refused) as caught:
                            sniff(output.getvalue(), format)
                        self.assertEqual(caught.exception.reason, 'unsupported_content')
                    else:
                        self.assertEqual(sniff(output.getvalue(), format), format)

    def test_default_does_not_identify_an_unrelated_part(self):
        import io
        import zipfile
        from moat8_converter.sniff import sniff
        output = io.BytesIO()
        with zipfile.ZipFile(output, 'w') as archive:
            archive.writestr('unrelated.xml', '<main/>')
            archive.writestr('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>')
        with self.assertRaises(Refused) as caught:
            sniff(output.getvalue(), 'xlsx')
        self.assertEqual(caught.exception.reason, 'unsupported_content')

    def test_unknown_and_requested_mismatch_are_refused(self):
        from moat8_converter.sniff import sniff
        for body, requested in [(b'unknown', 'pdf'), (b'%PDF-1.4', 'docx')]:
            with self.assertRaises(Refused) as caught:
                sniff(body, requested)
            self.assertEqual(caught.exception.reason, 'unsupported_content')

    def test_zip_formats_and_archive_gates(self):
        import io
        import zipfile
        from moat8_converter.sniff import sniff, ODF, OOXML
        def archive(entries):
            output = io.BytesIO()
            with zipfile.ZipFile(output, 'w') as target:
                for name, value in entries:
                    target.writestr(name, value)
            return output.getvalue()
        for mime, format in ODF.items():
            self.assertEqual(sniff(archive([('mimetype', mime)]), format), format)
        for mime, format in OOXML.items():
            part = {'docx':'/word/document.xml','pptx':'/ppt/presentation.xml','xlsx':'/xl/workbook.xml'}[format]
            xml = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="'+part+'" ContentType="' + mime + '"/></Types>'
            self.assertEqual(sniff(archive([('[Content_Types].xml', xml)]), format), format)
        for name in ('../bad', '/bad', 'bad\\file'):
            with self.assertRaises(Refused) as caught:
                sniff(archive([(name, '')]), 'docx')
            self.assertEqual(caught.exception.reason, 'malformed')
        spoof = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.ms-word.document.macroEnabled.main+xml"/><Default Extension="fake" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
        with self.assertRaises(Refused) as caught:
            sniff(archive([('[Content_Types].xml', spoof)]), 'docx')
        self.assertEqual(caught.exception.reason, 'unsupported_content')
        rels = '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="custom/main.xml"/></Relationships>'
        for actual, expected in [('application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', 'docx'), ('application/vnd.ms-word.document.macroEnabled.main+xml', None)]:
            xml = '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/custom/main.xml" ContentType="'+actual+'"/></Types>'
            body = archive([('_rels/.rels', rels), ('[Content_Types].xml', xml)])
            if expected:
                self.assertEqual(sniff(body, 'docx'), expected)
            else:
                with self.assertRaises(Refused) as caught:
                    sniff(body, 'docx')
                self.assertEqual(caught.exception.reason, 'unsupported_content')
        for body in (b'PK\x03\x04bad', bytes.fromhex('d0cf11e0a1b11ae1')):
            with self.assertRaises(Refused) as caught:
                sniff(body, 'xls')
            self.assertEqual(caught.exception.reason, 'malformed')
        self.assertEqual(sniff(b'padding%PDF-1.4', 'pdf'), 'pdf')
        for mime in ('application/vnd.ms-word.document.macroEnabled.main+xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.template.main+xml'):
            with self.assertRaises(Refused) as caught:
                sniff(archive([('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override ContentType="'+mime+'"/></Types>')]), 'docx')
            self.assertEqual(caught.exception.reason, 'unsupported_content')
        with self.assertRaises(Refused):
            sniff(archive([('[Content_Types].xml', '<!DOCTYPE x [<!ENTITY a "evil">]><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">&a;</Types>')]), 'docx')


def fault_child(connection, pipe):
    import os
    import signal
    import time
    from moat8_converter.service import child_preamble
    child_preamble(connection, pipe)
    mode = connection.recv(1)
    if mode == b'E':
        return
    os.write(pipe, b'\1\0\0\0\1')
    if mode == b'P':
        import ctypes
        dumpable = ctypes.CDLL(None).prctl(3,0,0,0,0)
        # The supervisor/test observer may read the child's nonsensitive proc
        # attribute; the sandboxed child must never reopen even its own files.
        connection.sendall(f'{os.getpid()}\n'.encode())
        connection.recv(1)
        os.write(pipe, encode_answer([('', '', 'md', str(dumpable))]))
    elif mode == b'B':
        answer = memoryview(encode_answer([('', '', 'md', 'x' * 1024 * 1024)]))
        while answer:
            answer = answer[os.write(pipe, answer):]
    elif mode == b'T':
        time.sleep(10)
    elif mode == b'S':
        os.kill(os.getpid(), signal.SIGTERM)
    elif mode == b'C':
        os.kill(os.getpid(), signal.SIGXCPU)
    elif mode == b'M':
        os.write(pipe, b'not a frame')
    elif mode == b'O':
        from moat8_converter.protocol import FRAME_LIMIT
        for _ in range(FRAME_LIMIT // 65536 + 2):
            os.write(pipe, b'x' * 65536)
    else:
        os.write(pipe, b'M8CV\1\4')


class Supervisor(unittest.TestCase):
    def setUp(self):
        import tempfile
        import multiprocessing
        import os
        import time
        from moat8_converter.service import serve
        self.directory = tempfile.TemporaryDirectory()
        self.path = self.directory.name + '/converter.sock'
        self.process = multiprocessing.get_context('fork').Process(target=serve, args=(self.path, 2, .3, fault_child))
        self.process.start()
        for _ in range(100):
            if os.path.exists(self.path):
                break
            time.sleep(.01)
        self.assertTrue(os.path.exists(self.path))

    def tearDown(self):
        self.process.terminate()
        self.process.join(2)
        self.directory.cleanup()

    def connect(self, mode):
        import socket
        connection = socket.socket(socket.AF_UNIX)
        connection.settimeout(3)
        connection.connect(self.path)
        connection.sendall(mode)
        return connection

    def answer(self, connection):
        with connection:
            data = b''
            while chunk := connection.recv(65536):
                data += chunk
        return decode_answer(data)

    def test_faults_are_named_and_next_request_survives(self):
        for mode, expected in [(b'T', 'timeout'), (b'S', 'crashed'), (b'C', 'timeout'), (b'M', 'crashed'), (b'O', 'output_too_large'), (b'E', 'crashed')]:
            self.assertEqual(self.answer(self.connect(mode)), expected)
            self.assertEqual(self.answer(self.connect(b'R')), 'unsupported_content')

    def test_preamble_is_nondumpable_with_oom_score_before_input(self):
        connection = self.connect(b'P')
        pid = connection.recv(100).decode().strip()
        with open(f'/proc/{int(pid)}/oom_score_adj') as value:
            self.assertEqual(value.read().strip(), '1000')
        connection.sendall(b'1')
        self.assertEqual(self.answer(connection), [('', '', 'md', '0')])

    def test_paused_reader_receives_complete_answer(self):
        import time
        connection = self.connect(b'B')
        time.sleep(2.4)
        self.assertEqual(self.answer(connection), [('', '', 'md', 'x' * 1024 * 1024)])

    def test_third_connection_waits_for_a_slot(self):
        import socket
        first, second, third = self.connect(b'T'), self.connect(b'T'), self.connect(b'R')
        third.settimeout(.1)
        with self.assertRaises(socket.timeout):
            third.recv(1)
        third.settimeout(3)
        self.assertEqual(self.answer(first), 'timeout')
        self.assertEqual(self.answer(second), 'timeout')
        self.assertEqual(self.answer(third), 'unsupported_content')

class ProductionWorkbook(unittest.TestCase):
    def test_million_rows_convert_exactly_under_real_child_limits(self):
        import hashlib
        import multiprocessing
        import os
        import socket
        import struct
        import tempfile
        import time
        from moat8_converter.corpus.generate import archive, parts, FIXTURES
        from moat8_converter.service import serve

        with tempfile.TemporaryDirectory() as directory:
            path = directory + '/converter.sock'
            process = multiprocessing.get_context('fork').Process(target=serve, args=(path,))
            process.start()
            try:
                original = parts(FIXTURES['xlsx'].read_bytes())
                worksheet = b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + b'<row><c><v>1</v></c></row>' * 1000000 + b'</sheetData></worksheet>'
                body = archive({**original, 'xl/worksheets/sheet1.xml': worksheet})
                for _ in range(100):
                    if os.path.exists(path):
                        break
                    time.sleep(.01)
                with socket.socket(socket.AF_UNIX) as connection:
                    connection.settimeout(31)
                    connection.connect(path)
                    connection.sendall(b'M8CV\1\4\0\0' + struct.pack('>I', len(body)) + body)
                    answer = bytearray()
                    while chunk := connection.recv(65536):
                        answer.extend(chunk)
                result = decode_answer(answer)
                self.assertIsInstance(result, list, result)
                self.assertEqual([(key, title, extension) for key, title, extension, _ in result], [('7', 'Data', 'csv'), ('2', 'Empty', 'csv')])
                self.assertEqual(len(result[0][3].encode()), 3000000)
                self.assertEqual(hashlib.sha256(result[0][3].encode()).hexdigest(), '38a73d9508ea5c294964b3abb7848b468ed6d7146a2f42b0239cba2988be2fbb')
                self.assertEqual(result[1][3], '')
            finally:
                process.terminate()
                process.join(2)


class RequestBoundary(unittest.TestCase):
    def test_real_child_size_gate_and_bad_request(self):
        import multiprocessing
        import os
        import socket
        import tempfile
        import time
        from moat8_converter.service import serve
        with tempfile.TemporaryDirectory() as directory:
            path = directory + '/socket'
            process = multiprocessing.get_context('fork').Process(target=serve, args=(path, 2, 1))
            process.start()
            try:
                for _ in range(100):
                    if os.path.exists(path):
                        break
                    time.sleep(.01)
                for request, expected in [(b'M8CV\1\1\0\0\2\0\0\1', b'M8CV\1\5'), (b'M8CV\1\xff', b''), (b'M8CV\1\1\0\0\0\0\0\x09%PDF-1.4\n', b'M8CV\1\3')]:
                    with socket.socket(socket.AF_UNIX) as connection:
                        connection.settimeout(3)
                        connection.connect(path)
                        connection.sendall(request)
                        connection.shutdown(socket.SHUT_WR)
                        data = b''
                        while chunk := connection.recv(100):
                            data += chunk
                        self.assertEqual(data, expected)
                # Health probes send no request and receive no frame.
                with socket.socket(socket.AF_UNIX) as connection:
                    connection.connect(path)
            finally:
                process.terminate()
                process.join(2)

class MoreFrames(unittest.TestCase):
    def test_invalid_answers_are_rejected(self):
        for answer in [b'M8CV\2', b'M8CV\1\xff', b'M8CV\0\0\0', b'M8CV\1\4extra', b'M8CV\0\0\1\0\0\1\0\0\0\1\xff']:
            with self.assertRaises((ValueError, UnicodeError)):
                decode_answer(answer)

class CompoundSniffing(unittest.TestCase):
    def test_workbook_encryption_and_unhandled_cfb_directory(self):
        import struct
        from moat8_converter.sniff import sniff
        def cfb(names):
            end, free = 0xfffffffe, 0xffffffff
            header = bytearray(512)
            header[:8] = bytes.fromhex('d0cf11e0a1b11ae1')
            struct.pack_into('<HHHHH', header, 24, 0x3e, 3, 0xfffe, 9, 6)
            struct.pack_into('<IIIIIIIII', header, 40, 0, 1, 1, 0, 4096, end, 0, end, 0)
            struct.pack_into('<109I', header, 76, 0, *([free] * 108))
            fat = [0xfffffffd, end] + [free] * 126
            directory = bytearray(512)
            def entry(index, name, kind, start, size, sibling=free, child=free):
                offset = index * 128
                encoded = (name + '\0').encode('utf-16-le')
                directory[offset:offset+len(encoded)] = encoded
                struct.pack_into('<HBBIII', directory, offset+64, len(encoded), kind, 1, free, sibling, child)
                struct.pack_into('<IQ', directory, offset+116, start, size)
            entry(0, 'Root Entry', 5, end, 0, child=1 if names else free)
            for index, name in enumerate(names, 1):
                start = 2 + (index-1)*8
                entry(index, name, 2, start, 4096, sibling=index+1 if index<len(names) else free)
                for sector in range(start,start+8):
                    fat[sector] = sector+1 if sector<start+7 else end
            return bytes(header) + struct.pack('<128I', *fat) + bytes(directory) + bytes(4096 * len(names))
        for stream in ('Workbook', 'Book'):
            self.assertEqual(sniff(cfb([stream]), 'xls'), 'xls')
            with self.assertRaises(Refused) as caught:
                sniff(cfb([stream]), 'pdf')
            self.assertEqual(caught.exception.reason, 'unsupported_content')
        for names, reason in [(['EncryptionInfo','EncryptedPackage'], 'encrypted'), (['WordDocument'], 'unsupported_content')]:
            with self.assertRaises(Refused) as caught:
                sniff(cfb(names), 'xls')
            self.assertEqual(caught.exception.reason, reason)

    def test_sender_rejects_unbounded_count_and_key(self):
        for artifacts in [ [('k'*1025, '', 'csv', '')], [('k', 't'*1025, 'csv', '')], [ (str(i), '', 'csv', '') for i in range(1025) ] ]:
            with self.assertRaises(Refused) as caught:
                encode_answer(artifacts)
            self.assertEqual(caught.exception.reason, 'output_too_large')

class ArchiveCeilings(unittest.TestCase):
    def test_zip_count_size_ratio_and_encryption_are_malformed(self):
        import io
        import struct
        import zipfile
        from moat8_converter.sniff import sniff
        def archive(count=1, content=b'x', compression=zipfile.ZIP_STORED):
            output=io.BytesIO()
            with zipfile.ZipFile(output, 'w', compression=compression) as target:
                for index in range(count):
                    target.writestr(str(index), content)
            return bytearray(output.getvalue())
        oversized=archive()
        directory=oversized.index(b'PK\1\2')
        struct.pack_into('<I', oversized, directory+24, 256*1024*1024+1)
        encrypted=archive()
        struct.pack_into('<H', encrypted, 6, 1)
        struct.pack_into('<H', encrypted, encrypted.index(b'PK\1\2')+8, 1)
        for body in (archive(10001), oversized, encrypted, archive(content=b'x'*(1024*1024+1), compression=zipfile.ZIP_DEFLATED)):
            with self.assertRaises(Refused) as caught:
                sniff(body, 'docx')
            self.assertEqual(caught.exception.reason, 'malformed')
