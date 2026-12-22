"""A hostile child scans private memory, including freed Python heap, for another answer."""
import ctypes
import mmap
import multiprocessing
import os
from pathlib import Path
import socket
import struct
import tempfile
import time
import unittest

from moat8_converter.protocol import OUTPUT_LIMIT, decode_answer, encode_answer, refusal, validate_answer_view
from moat8_converter.service import child_preamble, serve


def isolation_child(connection, pipe):
    # Trusted pre-input metadata only: every inherited private heap range is
    # scanned after receiving the needle and installing the real sandbox.
    ranges = []
    for line in Path('/proc/self/maps').read_text().splitlines():
        bounds, permissions, *_ = line.split()
        if permissions == 'rw-p':
            ranges.append(tuple(int(value, 16) for value in bounds.split('-')))
    child_preamble(connection, pipe)
    mode = connection.recv(1)
    os.write(pipe, b'\4\0\0\0\1')
    if mode == b'P':
        # Full sentinels exist only in this child, never in the supervisor/test closure.
        key = 'KEY-' + os.urandom(24).hex()
        title = 'TITLE-' + os.urandom(24).hex()
        text = 'TEXT-' + os.urandom(24).hex() + '\n' + 'x' * (2 * 1024 * 1024)
        answer = memoryview(encode_answer([(key, title, 'csv', text)]))
        while answer:
            answer = answer[os.write(pipe, answer):]
    elif mode == b'F':
        length = int.from_bytes(connection.recv(4, socket.MSG_WAITALL), 'big')
        answer = bytearray()
        while len(answer) < length:
            answer.extend(connection.recv(min(65536, length - len(answer))))
        os.write(pipe, answer)
    elif mode == b'L':
        answer = memoryview(encode_answer([('large', 'Large', 'csv', 'x' * OUTPUT_LIMIT)]))
        while answer:
            answer = answer[os.write(pipe, answer):]
    elif mode == b'R':
        os.write(pipe, refusal('unsupported_content'))
    elif mode == b'T':
        time.sleep(20)
    elif mode == b'E':
        os.write(pipe, encode_answer([('', '', 'md', str(len(os.environ)))]))
    else:
        length = int.from_bytes(connection.recv(2, socket.MSG_WAITALL), 'big')
        # Do not introduce the search needle into our own Python heap while probing it.
        needle = mmap.mmap(-1, 4096, flags=mmap.MAP_PRIVATE)
        needle.madvise(mmap.MADV_DONTFORK)
        offset = 0
        while offset < length:
            with memoryview(needle) as view:
                count = connection.recv_into(view[offset:length])
            if not count:
                raise ValueError('probe input ended')
            offset += count
        address = ctypes.addressof(ctypes.c_char.from_buffer(needle))
        library = ctypes.CDLL(None)
        library.memmem.argtypes = (ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t)
        library.memmem.restype = ctypes.c_void_p
        found = False
        # Includes glibc heap and anonymous Python arenas, not merely live Python objects.
        for start, end in ranges:
            if start <= address < end:  # Exclude only the probe's own protected needle mapping.
                continue
            if library.memmem(start, end - start, address, length):
                found = True
                break
        needle.close()
        os.write(pipe, encode_answer([('', '', 'md', 'found' if found else 'clean')]))


class MemoryIsolation(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.path = self.directory.name + '/socket'
        self.process = multiprocessing.get_context('fork').Process(target=serve, args=(self.path, 2, 5, isolation_child))
        self.process.start()
        for _ in range(200):
            if os.path.exists(self.path):
                break
            time.sleep(.01)
        self.assertTrue(os.path.exists(self.path))

    def tearDown(self):
        self.process.terminate()
        self.process.join(2)
        self.directory.cleanup()

    def connect(self, request):
        connection = socket.socket(socket.AF_UNIX)
        connection.settimeout(10)
        connection.connect(self.path)
        connection.sendall(request)
        return connection

    def response(self, connection, prefix=b''):
        with connection:
            data = bytearray(prefix)
            while chunk := connection.recv(65536):
                data.extend(chunk)
        return decode_answer(data)

    def probe(self, needle):
        raw = needle.encode('utf-8')
        return self.response(self.connect(b'S' + struct.pack('>H', len(raw)) + raw))[0][3]

    def test_concurrent_and_later_children_cannot_read_key_title_or_text(self):
        producer = self.connect(b'P')
        prefix = producer.recv(4096, socket.MSG_WAITALL)
        # The producer has exited and the supervisor holds/forwards a complete 2 MiB answer.
        position = 7
        key_length = int.from_bytes(prefix[position:position + 2], 'big')
        position += 2
        key = prefix[position:position + key_length].decode()
        position += key_length
        title_length = int.from_bytes(prefix[position:position + 2], 'big')
        position += 2
        title = prefix[position:position + title_length].decode()
        position += title_length + 5
        text_sentinel = prefix[position:].split(b'\n', 1)[0].decode()
        try:
            for needle in (key, title, text_sentinel):
                self.assertEqual(self.probe(needle), 'clean', 'concurrent answer leaked into forked child')
            artifacts = self.response(producer, prefix)
            self.assertEqual(artifacts[0][:3], (key, title, 'csv'))
            for needle in (key, title, text_sentinel):
                self.assertEqual(self.probe(needle), 'clean', 'freed answer heap leaked into later child')
        finally:
            producer.close()

    def test_parent_checks_utf8_counts_keys_and_codes_without_decoding_content(self):
        def frame(key=b'key', title=b'title', text=b'text', ext=2):
            return b'M8CV\0\0\1' + struct.pack('>H', len(key)) + key + struct.pack('>H', len(title)) + title + bytes([ext]) + struct.pack('>I', len(text)) + text
        for answer in [
            frame(key=b'\xff'), frame(title=b'\xc0\x80'), frame(text=b'\xed\xa0\x80'),
            frame(text=b'\xe0\x9f\xbf'), frame(text=b'\xf0\x8f\xbf\xbf'), frame(text=b'\x80'),
            frame(text=b'\xf4\x90\x80\x80'), frame(text=b'\xe2\x82'), frame(ext=3),
            frame(key=b'k' * 1025), frame(title=b't' * 1025), b'M8CV\0\x04\x01',
            encode_answer([('same', 'A', 'csv', 'a'), ('same', 'B', 'csv', 'b')]),
            frame() + b'trailing', frame()[:-1], b'M8CV\2', b'M8CV\1\xff',
        ]:
            with self.subTest(answer_size=len(answer)):
                result = self.response(self.connect(b'F' + struct.pack('>I', len(answer)) + answer))
                self.assertEqual(result, 'crashed')
        valid = frame(key='ключ'.encode(), title='💡'.encode(), text=('x' * 65535 + '€💡').encode())
        self.assertEqual(self.response(self.connect(b'F' + struct.pack('>I', len(valid)) + valid)), [('ключ', '💡', 'csv', 'x' * 65535 + '€💡')])
        self.assertEqual(self.response(self.connect(b'E')), [('', '', 'md', '0')])

    def test_maximum_text_answer_still_allows_a_waiting_child_to_timeout(self):
        # Reconfigure this isolated supervisor so the timeout overlaps large-frame validation.
        self.process.terminate()
        self.process.join(2)
        os.unlink(self.path)
        self.process = multiprocessing.get_context('fork').Process(target=serve, args=(self.path, 2, 1, isolation_child))
        self.process.start()
        for _ in range(200):
            if os.path.exists(self.path):
                break
            time.sleep(.01)
        started = time.monotonic()
        large = self.connect(b'L')
        waiting = self.connect(b'T')
        try:
            self.assertEqual(self.response(waiting), 'timeout')
            self.assertLess(time.monotonic() - started, 2)
            result = self.response(large)
            self.assertEqual(result[0][:3], ('large', 'Large', 'csv'))
            self.assertEqual(len(result[0][3]), OUTPUT_LIMIT)
            self.assertEqual(self.response(self.connect(b'R')), 'unsupported_content')
        finally:
            large.close()
            waiting.close()

    def test_maximum_common_prefix_sheet_keys_remain_distinct(self):
        artifacts = [('k' * 1020 + f'{number:04x}', 'Sheet', 'csv', '') for number in range(1024)]
        answer = encode_answer(artifacts)
        result = self.response(self.connect(b'F' + struct.pack('>I', len(answer)) + answer))
        self.assertEqual(result, artifacts)

class ValidatorState(unittest.TestCase):
    def test_suspended_utf8_has_no_payload_byte_or_partial_codepoint(self):
        for text in ('x' * 65535 + 'Q' + 'x' * 100, 'x' * 65531 + '💡' + 'x' * 100):
            answer = encode_answer([('', '', 'md', text)])
            with mmap.mmap(-1, len(answer), flags=mmap.MAP_PRIVATE) as buffer:
                buffer.madvise(mmap.MADV_DONTFORK)
                buffer.write(answer)
                validation = validate_answer_view(memoryview(buffer))
                checked = 0
                state = {}
                try:
                    while True:
                        try:
                            next(validation)
                        except StopIteration as result:
                            self.assertEqual(result.value, 'converted')
                            break
                        nested = validation.gi_yieldfrom
                        if nested is None:
                            continue
                        state = dict(nested.gi_frame.f_locals)
                        self.assertNotIn('byte', state)
                        self.assertEqual((state['remaining'], state['lower'], state['upper']), (0, 128, 191))
                        checked += 1
                    self.assertGreater(checked, 0)
                finally:
                    validation.close()
                    # Frame snapshots hold the borrowed view until explicitly released.
                    state.clear()
