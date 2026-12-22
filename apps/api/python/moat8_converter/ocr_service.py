"""Separate process/container, queue and slots; ordinary conversion never loads OCR."""
import os
from functools import partial

from PIL import Image, ImageDraw

from .ocr import Reader, Tesseract
from .service import child, serve


def main():
    # All plugins/models are trusted build artifacts, initialized before any request bytes exist.
    Image.init()
    engine = Tesseract()
    try:
        with Image.new('RGB', (640, 100), 'white') as image:
            ImageDraw.Draw(image).text((10, 30), 'Converter OCR warmup 12345', fill='black')
            engine.recognize(image)
        reader = Reader(engine)
        serve(os.environ.get('CONVERTER_SOCKET_PATH', '/run/moat8-converter/ocr.sock'),
              int(os.environ.get('CONVERTER_CHILDREN', '1')), child_main=partial(child, reader=reader))
    finally:
        engine.close()


if __name__ == '__main__':
    main()
