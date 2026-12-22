"""One request per connection. No names or content belong in diagnostics."""
import struct

MAGIC = b'M8CV'
INPUT_LIMIT = 32 * 1024 * 1024
OUTPUT_LIMIT = 64 * 1024 * 1024
FRAME_LIMIT = OUTPUT_LIMIT + 7 + 1024 * (2048 + 9)
FORMATS = dict(enumerate(('pdf', 'docx', 'pptx', 'xlsx', 'xls', 'odt', 'ods', 'odp', 'pdf_ocr_probe', 'png', 'jpeg'), 1))
# ocr_required is private routing, never a Source refusal or an infrastructure failure.
REASONS = dict(enumerate(('no_text', 'encrypted', 'malformed', 'unsupported_content', 'input_too_large', 'output_too_large', 'timeout', 'crashed', 'ocr_required'), 1))


class Refused(Exception):
    def __init__(self, reason):
        self.reason = reason
        super().__init__(reason)


def refusal(reason):
    return MAGIC + bytes((1, next(code for code, value in REASONS.items() if value == reason)))


def encode_answer(artifacts):
    if not 1 <= len(artifacts) <= 1024:
        raise Refused('no_text' if not artifacts else 'output_too_large')
    answer = bytearray(MAGIC + b'\0' + struct.pack('>H', len(artifacts)))
    total = 0
    for key, title, extension, text in artifacts:
        key, title, text = key.encode('utf-8'), title.encode('utf-8'), text.encode('utf-8')
        total += len(text)
        if total > OUTPUT_LIMIT or len(key) > 1024 or len(title) > 1024:
            raise Refused('output_too_large')
        answer.extend(struct.pack('>H', len(key)) + key + struct.pack('>H', len(title)) + title + bytes(({'md': 1, 'csv': 2}[extension],)) + struct.pack('>I', len(text)) + text)
    return answer


def decode_answer(answer):
    position = 0
    def take(count):
        nonlocal position
        if position + count > len(answer):
            raise ValueError('short frame')
        value = answer[position:position + count]
        position += count
        return value
    def integer(size):
        return int.from_bytes(take(size), 'big')
    if take(4) != MAGIC:
        raise ValueError('magic')
    status = integer(1)
    if status == 1:
        result = REASONS.get(integer(1))
        if result is None:
            raise ValueError('reason')
    elif status == 0:
        count = integer(2)
        if not 1 <= count <= 1024:
            raise ValueError('count')
        result, total, keys = [], 0, set()
        for _ in range(count):
            key_length = integer(2)
            if key_length > 1024:
                raise ValueError('key length')
            key = take(key_length).decode('utf-8')
            title_length = integer(2)
            if title_length > 1024:
                raise ValueError('title length')
            title = take(title_length).decode('utf-8')
            extension = {1: 'md', 2: 'csv'}.get(integer(1))
            length = integer(4)
            total += length
            if extension is None or total > OUTPUT_LIMIT or key in keys:
                raise ValueError('artifact')
            keys.add(key)
            result.append((key, title, extension, take(length).decode('utf-8')))
    else:
        raise ValueError('status')
    if position != len(answer):
        raise ValueError('trailing bytes')
    return result


def read_request(connection, metadata):
    def take(count):
        value = bytearray()
        while len(value) < count:
            part = connection.recv(min(count - len(value), 65536))
            if not part:
                raise ValueError('short request')
            value.extend(part)
        return bytes(value)
    if take(4) != MAGIC or take(1) != b'\1':
        raise ValueError('request header')
    code = take(1)[0]
    if code not in FORMATS:
        raise ValueError('format')
    length = int.from_bytes(take(2), 'big')
    if length > 1024:
        raise ValueError('name length')
    take(length).decode('utf-8')
    size = int.from_bytes(take(4), 'big')
    metadata(code, size)
    if size > INPUT_LIMIT:
        raise Refused('input_too_large')
    return FORMATS[code], take(size)


def validate_answer_view(answer):
    """Parent-only, bounded steps: never decode/copy file-derived keys, titles or text."""
    position = 0
    def take(count):
        nonlocal position
        if position + count > len(answer):
            raise ValueError('short frame')
        value = answer[position:position + count]
        position += count
        return value
    def integer(size):
        nonlocal position
        if position + size > len(answer):
            raise ValueError('short frame')
        value = struct.unpack_from({1: '>B', 2: '>H', 4: '>I'}[size], answer, position)[0]
        position += size
        return value
    def utf8(value):
        remaining, lower, upper = 0, 128, 191
        position = 0
        while position < len(value):
            end = min(position + 65532, len(value))
            for byte in value[position:end]:
                if remaining:
                    if not lower <= byte <= upper:
                        raise ValueError('UTF-8 continuation')
                    remaining -= 1
                    lower, upper = 128, 191
                elif byte < 128:
                    continue
                elif 194 <= byte <= 223:
                    remaining = 1
                elif 224 <= byte <= 239:
                    remaining = 2
                    lower = 160 if byte == 224 else 128
                    upper = 159 if byte == 237 else 191
                elif 240 <= byte <= 244:
                    remaining = 3
                    lower = 144 if byte == 240 else 128
                    upper = 143 if byte == 244 else 191
                else:
                    raise ValueError('UTF-8 lead')
            position = end
            # Finish at most three continuation bytes before a fork can inherit this frame.
            while remaining and position < len(value):
                byte = value[position]
                if not lower <= byte <= upper:
                    raise ValueError('UTF-8 continuation')
                position += 1
                remaining -= 1
                lower, upper = 128, 191
            if remaining:
                raise ValueError('UTF-8 truncation')
            del byte
            yield
    if take(4) != MAGIC:
        raise ValueError('magic')
    status = integer(1)
    if status == 1:
        outcome = REASONS.get(integer(1))
        if outcome is None:
            raise ValueError('reason')
    elif status == 0:
        count = integer(2)
        if not 1 <= count <= 1024:
            raise ValueError('count')
        total, keys = 0, []
        for _ in range(count):
            key_length = integer(2)
            if key_length > 1024:
                raise ValueError('key length')
            key_start = position
            key = take(key_length)
            yield from utf8(key)
            # ponytail: exact borrowed comparisons, at most 1024 keys; native non-retaining hashes if measured slow.
            if any(answer[start:start + length] == key for start, length in keys):
                raise ValueError('duplicate key')
            keys.append((key_start, key_length))
            title_length = integer(2)
            if title_length > 1024:
                raise ValueError('title length')
            yield from utf8(take(title_length))
            if integer(1) not in (1, 2):
                raise ValueError('extension')
            length = integer(4)
            total += length
            if total > OUTPUT_LIMIT:
                raise ValueError('text limit')
            yield from utf8(take(length))
            yield
        outcome = 'converted'
    else:
        raise ValueError('status')
    if position != len(answer):
        raise ValueError('trailing bytes')
    return outcome
