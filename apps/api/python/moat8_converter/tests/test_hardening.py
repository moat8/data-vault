"""A compromised reader exercises the real pre-input sandbox through the socket."""
import errno
import ctypes
import json
import os
import platform
import socket
import struct
import unittest

from moat8_converter.protocol import decode_answer, encode_answer
from moat8_converter.service import child, child_preamble


def sandbox_child(connection, pipe):
    child_preamble(connection, pipe)
    path = connection.recv(4096).decode()
    if path == 'alternatives':
        library = ctypes.CDLL(None, use_errno=True)
        library.syscall.restype = ctypes.c_long
        numbers = {'x86_64': (322, 56, 101), 'aarch64': (281, 220, 117)}[platform.machine()]
        how = (ctypes.c_uint64 * 3)(0, 0, 0)
        results = {}
        for name, number, arguments in (
            ('execveat', numbers[0], (-100, b'/missing-converter-test-executable', None, None, 0)),
            ('clone', numbers[1], (0x10000, None, None, None, 0)),  # Invalid CLONE_THREAD without SIGHAND/VM: never forks.
            ('ptrace', numbers[2], (-1, 0, None, None)),
            ('openat2', 437, (-100, b'/etc/passwd', ctypes.byref(how), ctypes.sizeof(how))),
            ('clone3', 435, (None, 0)),
            ('open_tree', 428, (-100, b'/', 0)),
            ('io_uring_setup', 425, (1, None)),
            ('io_uring_enter', 426, (-1, 0, 0, 0, None, 0)),
            ('io_uring_register', 427, (-1, 0, None, 0)),
        ):
            value = library.syscall(number, *arguments)
            results[name] = ctypes.get_errno() if value < 0 else 0
            if value >= 0:
                os.close(value)
        try:
            pid = os.fork()
            if pid == 0:
                os._exit(0)
            os.waitpid(pid, 0)
            results['fork'] = 0
        except OSError as error:
            results['fork'] = error.errno
        if platform.machine() == 'x86_64':
            for name, number in (('x32_execve', 0x40000000 | 520), ('legacy_x32_execve', 520)):
                value = library.syscall(number, b'/missing-converter-test-executable', None, None)
                results[name] = ctypes.get_errno() if value < 0 else 0
        os.write(pipe, b'\1\0\0\0\1' + encode_answer([('', '', 'md', json.dumps(results))]))
        return
    results = {}
    for name, operation in (
        ('open', lambda: os.open('/etc/passwd', os.O_RDONLY)),
        ('socket', lambda: socket.socket(socket.AF_INET)),
        ('execve', lambda: os.execve('/missing-converter-test-executable', ['test'], {})),
        ('unlink', lambda: os.unlink(path)),
    ):
        try:
            value = operation()
            if name == 'open':
                os.close(value)
            elif name == 'socket':
                value.close()
            results[name] = 0
        except OSError as error:
            results[name] = error.errno
    os.write(pipe, b'\1\0\0\0\1' + encode_answer([('', '', 'md', json.dumps(results))]))


def prerequisite_child(connection, pipe):
    # Trusted startup metadata only, before input. Report installation failures
    # through the existing pipe/socket seam without changing production logs.
    library = ctypes.CDLL(None, use_errno=True)
    abi = library.syscall(444, None, 0, 1)
    result = {'architecture': platform.machine(), 'landlock_abi': abi,
              'landlock_errno': ctypes.get_errno() if abi < 0 else 0}
    try:
        child_preamble(connection, pipe)
        result['preamble'] = 'installed'
    except OSError as error:
        result['preamble'] = {'operation': error.strerror, 'errno': error.errno}
    os.write(pipe, b'\0\0\0\0\0' + encode_answer([('', '', 'md', json.dumps(result))]))


class SocketBoundary(unittest.TestCase):
    child_main = staticmethod(child)
    def setUp(self):
        import multiprocessing
        import tempfile
        import time
        from moat8_converter.service import serve
        self.directory = tempfile.TemporaryDirectory()
        self.path = self.directory.name + '/socket'
        self.target = self.directory.name + '/retained'
        with open(self.target, 'w') as target:
            target.write('retained')
        self.process = multiprocessing.get_context('fork').Process(target=serve, args=(self.path, 2, 5, self.child_main))
        self.process.start()
        for _ in range(100):
            if os.path.exists(self.path):
                break
            time.sleep(.01)
        self.assertTrue(os.path.exists(self.path))

    def request(self, body):
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(3)
            connection.connect(self.path)
            connection.sendall(body)
            answer = bytearray()
            while chunk := connection.recv(65536):
                answer.extend(chunk)
        return decode_answer(answer)

    def tearDown(self):
        self.process.terminate()
        self.process.join(2)
        self.directory.cleanup()


class ChildSandbox(SocketBoundary):
    child_main = staticmethod(sandbox_child)

    def test_child_cannot_open_execute_create_socket_or_unlink(self):
        result = json.loads(self.request(self.target.encode())[0][3])
        self.assertEqual(result, {'open': errno.EPERM, 'socket': errno.EPERM, 'execve': errno.EPERM, 'unlink': errno.EACCES})
        self.assertTrue(os.path.exists(self.target))

    def test_alternative_syscalls_cannot_bypass_the_child_filter(self):
        results = json.loads(self.request(b'alternatives')[0][3])
        expected = {name: errno.EPERM for name in ('execveat', 'clone', 'ptrace', 'openat2', 'clone3', 'open_tree', 'io_uring_setup', 'io_uring_enter', 'io_uring_register', 'fork')}
        if platform.machine() == 'x86_64':
            expected.update(x32_execve=errno.EPERM, legacy_x32_execve=errno.EPERM)
        self.assertEqual(results, expected)


class SandboxPrerequisites(SocketBoundary):
    child_main = staticmethod(prerequisite_child)

    def test_builtin_profile_and_kernel_allow_real_preinput_sandbox(self):
        result = json.loads(self.request(b'')[0][3])
        print('sandbox_prerequisites=' + json.dumps(result), flush=True)
        self.assertEqual(result['preamble'], 'installed', result)
        self.assertIn(result['landlock_abi'], (5, 6, 7), result)


class HardenedReaders(SocketBoundary):
    def test_existing_nondefault_xml_encoding_still_converts(self):
        from moat8_converter.corpus.generate import archive
        # This encoding happens in the client after the supervisor was forked;
        # it cannot accidentally preload a codec in the converter process.
        xml = '<?xml version="1.0" encoding="windows-1251"?><office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0"><office:body><office:text><text:p>Привет</text:p></office:text></office:body></office:document-content>'
        body = archive({'mimetype': b'application/vnd.oasis.opendocument.text', 'content.xml': xml.encode('cp1251')})
        self.assertEqual(self.request(b'M8CV\1\6\0\0' + struct.pack('>I', len(body)) + body), [('', '', 'md', 'Привет')])

    def test_existing_legacy_xls_codepages_still_convert(self):
        from io import BytesIO
        import olefile
        from moat8_converter.corpus.generate import FIXTURES, PACKAGE
        for codepage in (1251, 932):
            with self.subTest(codepage=codepage):
                compound = BytesIO(FIXTURES['xls'].read_bytes())
                with olefile.OleFileIO(compound, write_mode=True) as source:
                    workbook = bytearray(source.openstream('Workbook').read())
                    offset = 0
                    while offset + 4 <= len(workbook):
                        record, length = struct.unpack_from('<HH', workbook, offset)
                        if record == 0x42:  # BIFF CODEPAGE record.
                            struct.pack_into('<H', workbook, offset + 4, codepage)
                            break
                        offset += length + 4
                    else:
                        self.fail('fixture lacks CODEPAGE')
                    source.write_stream('Workbook', bytes(workbook))
                body = compound.getvalue()
                golden = (PACKAGE / 'tests/fixtures/books/xls-data.csv').read_bytes().decode()
                self.assertEqual(self.request(b'M8CV\1\5\0\0' + struct.pack('>I', len(body)) + body), [('Data', 'Data', 'csv', golden), ('Empty', 'Empty', 'csv', '')])
