import io
import zipfile

from defusedxml import ElementTree
from defusedxml.expatreader import DefusedExpatParser
from xml.sax.handler import ContentHandler, feature_namespaces
from xml.sax.xmlreader import InputSource
import olefile

from .protocol import Refused

ODF = {'application/vnd.oasis.opendocument.text': 'odt', 'application/vnd.oasis.opendocument.spreadsheet': 'ods', 'application/vnd.oasis.opendocument.presentation': 'odp'}
OOXML = {'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml': 'docx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml': 'pptx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml': 'xlsx'}



class XmlValidationParser(DefusedExpatParser):
    """Validate in Expat without building discarded SAX names/attributes per cell."""
    def reset(self):
        super().reset()
        # Keep defusedxml's DTD/entity/external handlers and native namespace
        # validation. Only unused content notifications are disabled.
        for handler in ('StartElementHandler', 'EndElementHandler', 'CharacterDataHandler', 'ProcessingInstructionHandler', 'StartNamespaceDeclHandler', 'EndNamespaceDeclHandler'):
            setattr(self._parser, handler, None)


class XmlParts(ContentHandler):
    """Collect XML part declarations only; discard all character content."""
    def __init__(self):
        super().__init__()
        self.parts, self.extensions = set(), set()

    def startElementNS(self, name, qualified_name, attributes):
        namespace, local = name
        manifest = 'urn:oasis:names:tc:opendocument:xmlns:manifest:1.0'
        if namespace == 'http://schemas.openxmlformats.org/package/2006/content-types' and local in ('Default', 'Override'):
            content_type = attributes.get((None, 'ContentType'), '')
            part = attributes.get((None, 'PartName'), '').lstrip('/')
            extension = attributes.get((None, 'Extension'), '').lower() if local == 'Default' else None
        elif namespace == manifest and local == 'file-entry':
            content_type = attributes.get((manifest, 'media-type'), '')
            part = attributes.get((manifest, 'full-path'), '').lstrip('/')
            extension = None
        else:
            return
        content_type = content_type.split(';', 1)[0].lower()
        if content_type not in ('application/xml', 'text/xml') and not content_type.endswith('+xml'):
            return
        if extension is not None:
            self.extensions.add(extension)
        else:
            self.parts.add(part)


def xml_prefix(stream):
    """Recognise an XML opening independently of attacker-controlled part declarations."""
    prefix = stream.read(4)
    # XML autodetection signatures for non-ASCII-compatible encodings.
    if prefix == b'\x4c\x6f\xa7\x94' or prefix.startswith(b'+/v'):
        return True
    width, order = 1, 'big'
    for marker, size, endian in (
        (b'\xff\xfe\0\0', 4, 'little'), (b'\0\0\xfe\xff', 4, 'big'),
        (b'\xff\xfe', 2, 'little'), (b'\xfe\xff', 2, 'big'),
        (b'\xef\xbb\xbf', 1, 'big'),
    ):
        if prefix.startswith(marker):
            prefix = prefix[len(marker):]
            width, order = size, endian
            break
    else:
        if len(prefix) == 4:
            if prefix[1:] == b'\0\0\0':
                width, order = 4, 'little'
            elif prefix[:3] == b'\0\0\0':
                width = 4
            elif prefix[1] == prefix[3] == 0:
                width, order = 2, 'little'
            elif prefix[0] == prefix[2] == 0:
                width = 2
    prefix += stream.read(4096)
    while prefix:
        for position in range(0, len(prefix), width):
            value = int.from_bytes(prefix[position:position + width], order)
            if value not in (9, 10, 13, 32):
                return value == 60  # '<': declaration, DOCTYPE, comment or root element.
        prefix = stream.read(4096)
    return False


def check_xml(archive):
    def parse(part, handler=None):
        # Explicit imports above warm Expat before fork; a byte stream opens no path.
        parser_type = DefusedExpatParser if handler is not None else XmlValidationParser
        parser = parser_type(forbid_dtd=True, forbid_entities=True, forbid_external=True)
        parser.setFeature(feature_namespaces, True)
        if handler is not None:
            parser.setContentHandler(handler)
        with archive.open(part) as stream:
            source = InputSource()
            source.setByteStream(stream)
            parser.parse(source)
    declarations = XmlParts()
    names = set(archive.namelist())
    metadata = names.intersection(('[Content_Types].xml', 'META-INF/manifest.xml'))
    for name in metadata:
        parse(name, declarations)
    for entry in archive.infolist():
        extension = entry.filename.rsplit('.', 1)[-1].lower() if '.' in entry.filename else ''
        if entry.filename in metadata:
            continue
        declared = extension in ('xml', 'rels') or extension in declarations.extensions or entry.filename in declarations.parts
        # Libraries may follow a relationship into XML despite a false ContentType/Type.
        # Probe every other part; ordinary binary images/OLE/embedded archives are not XML.
        with archive.open(entry) as stream:
            candidate = declared or xml_prefix(stream)
        if candidate:
            parse(entry)


def checked_zip(body):
    try:
        archive = zipfile.ZipFile(io.BytesIO(body))
        entries = archive.infolist()
        if len(entries) > 10000 or sum(e.file_size for e in entries) > 256 * 1024 * 1024:
            raise Refused('malformed')
        for entry in entries:
            if (entry.filename.startswith('/') or '\\' in entry.filename or '..' in entry.filename or entry.flag_bits & 1 or (entry.file_size > 1024 * 1024 and entry.file_size > 100 * entry.compress_size)):
                raise Refused('malformed')
        check_xml(archive)
        return archive
    except MemoryError:
        if 'archive' in locals():
            archive.close()
        raise
    except Exception:
        if 'archive' in locals():
            archive.close()
        raise Refused('malformed') from None


def sniff(body, requested):
    try:
        if b'%PDF-' in body[:1024]:
            detected = 'pdf'
        elif body.startswith(b'\x89PNG\r\n\x1a\n'):
            detected = 'png'
        elif body.startswith(b'\xff\xd8\xff'):
            detected = 'jpeg'
        elif body.startswith(b'PK\x03\x04'):
            with checked_zip(body) as archive:
                names = archive.namelist()
                if 'mimetype' in names:
                    detected = ODF.get(archive.read('mimetype').decode('utf-8'))
                elif '[Content_Types].xml' in names:
                    root = ElementTree.fromstring(archive.read('[Content_Types].xml'), forbid_dtd=True)
                    main_parts = {'/word/document.xml', '/ppt/presentation.xml', '/xl/workbook.xml'}
                    if '_rels/.rels' in names:
                        relationships = ElementTree.fromstring(archive.read('_rels/.rels'), forbid_dtd=True)
                        mains = [e for e in relationships if e.tag == '{http://schemas.openxmlformats.org/package/2006/relationships}Relationship' and e.attrib.get('Type') in ('http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument', 'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument')]
                        if len(mains) != 1 or mains[0].attrib.get('TargetMode') == 'External':
                            raise Refused('unsupported_content')
                        target = mains[0].attrib.get('Target', '')
                        if not target or '..' in target or '\\' in target:
                            raise Refused('malformed')
                        main_parts = {'/' + target.lstrip('/')}
                    declarations = []
                    for part in main_parts:
                        overrides = [e for e in root if e.tag == '{http://schemas.openxmlformats.org/package/2006/content-types}Override' and e.attrib.get('PartName') == part]
                        if overrides:
                            declarations.extend(overrides)
                        elif part.lstrip('/') in names:
                            extension = part.rsplit('/', 1)[-1].rsplit('.', 1)[-1].lower()
                            declarations.extend(e for e in root if e.tag == '{http://schemas.openxmlformats.org/package/2006/content-types}Default' and e.attrib.get('Extension', '').lower() == extension)
                    formats = {OOXML[e.attrib['ContentType']] for e in declarations if e.attrib.get('ContentType') in OOXML}
                    if any(e.attrib.get('ContentType') not in OOXML for e in declarations):
                        formats = set()
                    detected = next(iter(formats)) if len(formats) == 1 else None
                else:
                    detected = None
        elif body.startswith(bytes.fromhex('d0cf11e0a1b11ae1')):
            with olefile.OleFileIO(io.BytesIO(body), raise_defects=olefile.DEFECT_INCORRECT) as archive:
                if archive.exists('EncryptionInfo') and archive.exists('EncryptedPackage'):
                    raise Refused('encrypted')
                detected = 'xls' if archive.exists('Workbook') or archive.exists('Book') else None
        else:
            detected = None
        if detected != requested:
            raise Refused('unsupported_content')
        return detected
    except (Refused, MemoryError):
        raise
    except Exception:
        raise Refused('malformed') from None
