"""Bounded in-memory OCR. Only the dedicated OCR supervisor loads this module's engine."""
import ctypes
import io
import math
import warnings
from contextlib import closing

import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError

from .documents import joined
from .protocol import Refused

DPI = 200
MAX_PAGE_PIXELS = 8_000_000
MAX_TOTAL_PIXELS = 64_000_000
MAX_DIMENSION = 16_000
MAX_DOCUMENT_PAGES = 200
MAX_OCR_PAGES = 16


class Tesseract:
    """Pinned C API; models initialize before fork, never from document-derived paths."""
    def __init__(self, library='/opt/tesseract/lib/libtesseract.so', models='/opt/tesseract/tessdata'):
        self.lib = ctypes.CDLL(library)
        signatures = {
            'TessBaseAPICreate': ([], ctypes.c_void_p),
            'TessBaseAPIInit3': ([ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p], ctypes.c_int),
            'TessBaseAPISetPageSegMode': ([ctypes.c_void_p, ctypes.c_int], None),
            'TessBaseAPISetVariable': ([ctypes.c_void_p, ctypes.c_char_p, ctypes.c_char_p], ctypes.c_int),
            'TessBaseAPISetSourceResolution': ([ctypes.c_void_p, ctypes.c_int], None),
            'TessBaseAPISetImage': ([ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int], None),
            'TessBaseAPIGetUTF8Text': ([ctypes.c_void_p], ctypes.c_void_p),
            'TessDeleteText': ([ctypes.c_void_p], None),
            'TessBaseAPIClear': ([ctypes.c_void_p], None),
            'TessBaseAPIDelete': ([ctypes.c_void_p], None),
        }
        for name, (arguments, result) in signatures.items():
            function = getattr(self.lib, name)
            function.argtypes, function.restype = arguments, result
        self.api = self.lib.TessBaseAPICreate()
        if not self.api:
            raise RuntimeError('OCR initialization failed')
        if self.lib.TessBaseAPIInit3(self.api, models.encode(), b'eng+rus'):
            self.close()
            raise RuntimeError('OCR model initialization failed')
        self.lib.TessBaseAPISetPageSegMode(self.api, 3)
        # Sauvola keeps local stroke/dot contrast before recognition. No character rewriting:
        # measured against the fixed EN/RU/mixed corpus, including isolated ё/ъ and Latin codes.
        if not self.lib.TessBaseAPISetVariable(self.api, b'thresholding_method', b'2'):
            self.close()
            raise RuntimeError('OCR threshold initialization failed')

    def recognize(self, image):
        with image.convert('RGB') as rgb:
            raw = ctypes.create_string_buffer(rgb.tobytes())
            self.lib.TessBaseAPISetImage(self.api, raw, rgb.width, rgb.height, 3, rgb.width * 3)
            self.lib.TessBaseAPISetSourceResolution(self.api, DPI)
            pointer = self.lib.TessBaseAPIGetUTF8Text(self.api)
            try:
                if not pointer:
                    raise Refused('crashed')
                return ctypes.string_at(pointer).decode('utf-8').strip()
            finally:
                if pointer:
                    self.lib.TessDeleteText(pointer)
                self.lib.TessBaseAPIClear(self.api)

    def close(self):
        if self.api:
            self.lib.TessBaseAPIDelete(self.api)
            self.api = None


def check_dimensions(width, height):
    if (not math.isfinite(width) or not math.isfinite(height) or width <= 0 or height <= 0
            or width > MAX_DIMENSION or height > MAX_DIMENSION or width * height > MAX_PAGE_PIXELS):
        raise Refused('input_too_large')


class Reader:
    def __init__(self, engine):
        self.engine = engine

    def image_text(self, format, body):
        try:
            with warnings.catch_warnings():
                warnings.simplefilter('error', Image.DecompressionBombWarning)
                with Image.open(io.BytesIO(body), formats=['PNG', 'JPEG']) as image:
                    if image.format != {'png': 'PNG', 'jpeg': 'JPEG'}[format]:
                        raise Refused('unsupported_content')
                    check_dimensions(*image.size)
                    if getattr(image, 'n_frames', 1) != 1:
                        raise Refused('unsupported_content')
                    image.load()
                    with ImageOps.exif_transpose(image) as oriented:
                        if 'A' in oriented.getbands() or 'transparency' in oriented.info:
                            with oriented.convert('RGBA') as rgba, Image.new('RGB', oriented.size, 'white') as canvas:
                                with rgba.getchannel('A') as alpha:
                                    canvas.paste(rgba, mask=alpha)
                                return self.engine.recognize(canvas)
                        return self.engine.recognize(oriented)
        except (Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise Refused('input_too_large') from None
        except (UnidentifiedImageError, OSError, ValueError, SyntaxError):
            raise Refused('malformed') from None

    def pdf_text(self, body):
        try:
            document = pdfium.PdfDocument(body)
        except pdfium.PdfiumError as error:
            raise Refused('encrypted' if error.err_code == pdfium.raw.FPDF_ERR_PASSWORD else 'malformed') from None
        has_text = False
        def pages():
            nonlocal has_text
            ocr_pages, total_pixels = 0, 0
            if len(document) > MAX_DOCUMENT_PAGES:
                raise Refused('input_too_large')
            for index in range(len(document)):
                with closing(document[index]) as page, closing(page.get_textpage()) as text:
                    value = text.get_text_range().replace('\r\n', '\n') if text.count_chars() else ''
                    if not value.strip():
                        ocr_pages += 1
                        if ocr_pages > MAX_OCR_PAGES:
                            raise Refused('input_too_large')
                        width, height = page.get_size()
                        check_dimensions(width * DPI / 72, height * DPI / 72)
                        width, height = math.ceil(width * DPI / 72), math.ceil(height * DPI / 72)
                        check_dimensions(width, height)
                        total_pixels += width * height
                        if total_pixels > MAX_TOTAL_PIXELS:
                            raise Refused('input_too_large')
                        with closing(page.render(scale=DPI / 72)) as bitmap, bitmap.to_pil() as image:
                            value = self.engine.recognize(image)
                    has_text = has_text or bool(value.strip())
                    yield value if value.strip() else f'<!-- page {index + 1}: no text -->'
        with document:
            result = joined(pages())
        if not has_text:
            raise Refused('no_text')
        return result

    def convert(self, format, body):
        if format == 'pdf':
            result = self.pdf_text(body)
        elif format in ('png', 'jpeg'):
            result = self.image_text(format, body)
            if not result.strip():
                raise Refused('no_text')
        else:
            raise Refused('unsupported_content')
        return [('', '', 'md', result)]
