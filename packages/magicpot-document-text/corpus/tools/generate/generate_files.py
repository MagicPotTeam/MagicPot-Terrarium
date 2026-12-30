"""Generates the real-file corpus samples (python-docx, openpyxl, python-pptx, msoffcrypto-tool).

Every file is written to the output folder together with index.json, which lists for each file
its format, a short description and the generator that produced it. Metadata written by the
libraries (author, last-modified-by, created/modified) is replaced by fixed values; the script
refuses to emit a file that still carries a local user name, a path or a person's name.

Sections:
  zipwrite   - a small ZIP writer with full control over flags, data descriptors and names
  package    - helper that rewrites an OOXML package (drop parts/relationships, fix metadata)
  docx / xlsx / pptx generators
"""
from __future__ import annotations

import datetime as dt
import getpass
import io
import json
import os
import re
import struct
import sys
import zlib

from docx import Document
from docx.enum.text import WD_BREAK
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.shared import Inches
from openpyxl import Workbook
from openpyxl.cell.rich_text import CellRichText, TextBlock
from openpyxl.cell.text import InlineFont
from openpyxl.comments import Comment
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches as PptInches

AUTHOR = "MagicPot"
FIXED_TIME = "2020-01-01T00:00:00Z"
FIXED_DT = (2020, 1, 1, 0, 0, 0)
# The account this runs under, the author python-pptx writes by default, and traces of a path.
FORBIDDEN = (getpass.getuser(), "Canny", "AppData", "Users\\", "Users/", "kohaku")

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), ".work", "generated")
os.makedirs(OUT, exist_ok=True)

SAMPLE_TEXT = {
    "cjk": "日本語の段落 中文段落 한국어 단락",
    "emoji": "🙂 🧑‍💻 👍🏽 🇯🇵 👨‍👩‍👧‍👦 ☺︎ ™©®",
    "rtl": "مرحبا بالعالم שלום עולם ۱۲۳٤٥",
    "combining": "e\u0301 a\u030a \u0301 n\u0303",
    "spaces": "  leading and trailing  \u00a0\u2003\t",
}

# --------------------------------------------------------------------------------------
# zipwrite
# --------------------------------------------------------------------------------------


def raw_deflate(data: bytes) -> bytes:
    co = zlib.compressobj(6, zlib.DEFLATED, -15)
    return co.compress(data) + co.flush()


UTF8_FLAG = 0x800
DOS_TIME = 0
DOS_DATE = ((FIXED_DT[0] - 1980) << 9) | (FIXED_DT[1] << 5) | FIXED_DT[2]


class Entry:
    def __init__(self, name: str, data: bytes, *, method: int = 8, flags: int = 0,
                 utf8_flag: bool | None = None, extra: bytes = b"", comment: bytes = b""):
        self.name = name
        self.data = data
        self.method = method
        ascii_only = all(ord(character) < 0x80 for character in name)
        if utf8_flag is None:
            utf8_flag = not ascii_only
        if utf8_flag and ascii_only:
            raise ValueError("the UTF-8 flag is only meaningful for a non-ASCII name")
        self.flags = flags | (UTF8_FLAG if utf8_flag else 0)
        self.extra = extra
        self.comment = comment


def write_zip(entries: list[Entry], *, comment: bytes = b"", descriptor: bool = False,
              local_flags_override: dict[str, int] | None = None) -> bytes:
    """Minimal ZIP writer: fixed timestamps, host 0 (FAT), version 20, STORE or DEFLATE."""
    out = io.BytesIO()
    central = io.BytesIO()
    offset = 0
    for entry in entries:
        flags = entry.flags | (0x8 if descriptor else 0)
        data = raw_deflate(entry.data) if entry.method == 8 else entry.data
        crc = zlib.crc32(entry.data) & 0xFFFFFFFF
        name_bytes = entry.name.encode("utf-8")
        local_flags = (local_flags_override or {}).get(entry.name, flags)
        local = struct.pack("<IHHHHHIIIHH", 0x04034B50, 20, local_flags, entry.method, DOS_TIME, DOS_DATE,
                            0 if descriptor else crc, 0 if descriptor else len(data),
                            0 if descriptor else len(entry.data), len(name_bytes), len(entry.extra))
        out.write(local + name_bytes + entry.extra + data)
        if descriptor:
            out.write(struct.pack("<IIII", 0x08074B50, crc, len(data), len(entry.data)))
        central.write(struct.pack("<IHHHHHHIIIHHHHHII", 0x02014B50, 20, 20, flags, entry.method, DOS_TIME, DOS_DATE,
                                  crc, len(data), len(entry.data), len(name_bytes),
                                  len(entry.extra), len(entry.comment), 0, 0, 0, offset)
                      + name_bytes + entry.extra + entry.comment)
        offset += (len(local) + len(name_bytes) + len(entry.extra) + len(data)
                   + (16 if descriptor else 0))
    central_bytes = central.getvalue()
    out.write(central_bytes)
    out.write(struct.pack("<IHHHHIIH", 0x06054B50, 0, 0, len(entries), len(entries),
                          len(central_bytes), offset, len(comment)) + comment)
    return out.getvalue()


def read_zip(data: bytes) -> tuple[list[tuple[str, bytes, int, bool, bool]], bytes]:
    """Entries as (name, payload, method, utf8 flag, data descriptor flag) plus the archive comment."""
    import zipfile
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        entries = [
            (info.filename, archive.read(info), info.compress_type, bool(info.flag_bits & UTF8_FLAG), bool(info.flag_bits & 0x8))
            for info in archive.infolist()
        ]
        return entries, archive.comment


def rebuild(
    data: bytes,
    *,
    comment: bytes | None = None,
    descriptor: bool | None = None,
    store: bool | None = None,
    flags: dict[str, int] | None = None,
    local_flags: dict[str, int] | None = None,
    names: dict[str, tuple[str, bool]] | None = None,
) -> bytes:
    """Re-emits a package with the same entries under different container-level conditions; what is
    not given is kept (method, name flags, data descriptors, archive comment)."""
    entries = []
    source, archive_comment = read_zip(data)
    for name, payload, method, utf8_flag, _ in source:
        new_name, forced_flag = (names or {}).get(name, (name, utf8_flag))
        entries.append(
            Entry(
                new_name,
                payload,
                method=0 if store else method,
                flags=(flags or {}).get(name, 0),
                utf8_flag=forced_flag,
            )
        )
    any_descriptor = descriptor if descriptor is not None else any(item[4] for item in source)
    return write_zip(
        entries,
        comment=archive_comment if comment is None else comment,
        descriptor=any_descriptor,
        local_flags_override=local_flags,
    )


# --------------------------------------------------------------------------------------
# package rewriting
# --------------------------------------------------------------------------------------

REL_RE = re.compile(r"<Relationship\b[^>]*/>", re.S)
ATTR_RE = re.compile(r'(\w+)="([^"]*)"')
OVERRIDE_RE = re.compile(r'<Override\b[^>]*/>', re.S)
DEFAULT_RE = re.compile(r'<Default\b[^>]*/>', re.S)


def _attrs(tag: str) -> dict[str, str]:
    return dict(ATTR_RE.findall(tag))


class Package:
    """Ordered view of an OOXML package as a dict of part name -> bytes."""

    def __init__(self, data: bytes):
        self.parts: dict[str, bytes] = {name: payload for name, payload, _, _, _ in read_zip(data)[0]}

    def rels_name(self, part: str) -> str:
        if part == "":
            return "_rels/.rels"
        folder, _, leaf = part.rpartition("/")
        return f"{folder}/_rels/{leaf}.rels"

    def drop_relationships(self, rels: str, type_suffixes: tuple[str, ...]) -> list[str]:
        """Removes Relationship elements whose Type ends with one of the suffixes; returns targets."""
        if rels not in self.parts:
            return []
        dropped: list[str] = []

        def keep(match: re.Match) -> str:
            attrs = _attrs(match.group(0))
            if attrs.get("Type", "").rsplit("/", 1)[-1] in type_suffixes:
                dropped.append(attrs["Target"])
                return ""
            return match.group(0)

        self.parts[rels] = REL_RE.sub(keep, self.parts[rels].decode("utf-8")).encode("utf-8")
        return dropped

    def drop_override(self, part: str) -> None:
        def keep(match: re.Match) -> str:
            return "" if _attrs(match.group(0)).get("PartName") == "/" + part else match.group(0)

        self.parts["[Content_Types].xml"] = OVERRIDE_RE.sub(
            keep, self.parts["[Content_Types].xml"].decode("utf-8")).encode("utf-8")

    def drop_default(self, extension: str) -> None:
        def keep(match: re.Match) -> str:
            return "" if _attrs(match.group(0)).get("Extension", "").lower() == extension else match.group(0)

        self.parts["[Content_Types].xml"] = DEFAULT_RE.sub(
            keep, self.parts["[Content_Types].xml"].decode("utf-8")).encode("utf-8")

    def drop_part_tree(self, source: str, type_suffixes: tuple[str, ...]) -> None:
        """Drops relationships of the given types from the rels of `source`, their parts and overrides."""
        for target in self.drop_relationships(self.rels_name(source), type_suffixes):
            resolved = resolve(source, target)
            self.drop(resolved)
            self.drop(self.rels_name(resolved))
            self.drop_override(resolved)

    def drop(self, part: str | None) -> None:
        if part is not None:
            self.parts.pop(part, None)

    def drop_prefix(self, prefix: str) -> None:
        for name in [n for n in self.parts if n.startswith(prefix)]:
            self.parts.pop(name)

    def add(self, part: str, payload: bytes) -> None:
        self.parts[part] = payload

    def add_override(self, part: str, content_type: str) -> None:
        xml = self.parts["[Content_Types].xml"].decode("utf-8")
        xml = xml.replace("</Types>", f'<Override PartName="/{part}" ContentType="{content_type}"/></Types>')
        self.parts["[Content_Types].xml"] = xml.encode("utf-8")

    def add_default(self, extension: str, content_type: str) -> None:
        xml = self.parts["[Content_Types].xml"].decode("utf-8")
        if f'Extension="{extension}"' not in xml:
            xml = xml.replace("</Types>", f'<Default Extension="{extension}" ContentType="{content_type}"/></Types>')
        self.parts["[Content_Types].xml"] = xml.encode("utf-8")

    def add_relationship(self, source: str, rel_id: str, type_suffix: str, target: str, mode: str = "") -> None:
        rels = self.rels_name(source)
        xml = self.parts[rels].decode("utf-8") if rels in self.parts else (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>')
        mode_attr = f' TargetMode="{mode}"' if mode else ""
        xml = xml.replace("</Relationships>",
                          f'<Relationship Id="{rel_id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/{type_suffix}"'
                          f' Target="{target}"{mode_attr}/></Relationships>')
        self.parts[rels] = xml.encode("utf-8")

    def relativize_targets(self, source: str) -> int:
        """Turns absolute pack URIs ('/xl/worksheets/sheet1.xml') into targets relative to `source`."""
        rels = self.rels_name(source)
        if rels not in self.parts:
            return 0
        count = 0
        folder = source.rpartition("/")[0]

        def fix(match: re.Match) -> str:
            nonlocal count
            attrs = _attrs(match.group(0))
            target = attrs.get("Target", "")
            if not target.startswith("/"):
                return match.group(0)
            count += 1
            absolute = target[1:]
            if folder and absolute.startswith(folder + "/"):
                relative = absolute[len(folder) + 1:]
            elif folder:
                relative = "../" * (folder.count("/") + 1) + absolute
            else:
                relative = absolute
            return match.group(0).replace(f'Target="{target}"', f'Target="{relative}"')

        self.parts[rels] = REL_RE.sub(fix, self.parts[rels].decode("utf-8")).encode("utf-8")
        return count

    def relativize_all(self) -> int:
        """Relativizes the targets of every relationship part (openpyxl writes absolute pack URIs)."""
        count = 0
        for name in list(self.parts):
            if not name.endswith(".rels"):
                continue
            if name == "_rels/.rels":
                source = ""
            else:
                folder, _, leaf = name.rpartition("/")  # 'xl/_rels', 'workbook.xml.rels'
                source = f"{folder[:-6]}/{leaf[:-5]}"
            count += self.relativize_targets(source)
        return count

    def sanitize_core(self) -> None:
        """Fixed author and timestamps in docProps/core.xml."""
        core = "docProps/core.xml"
        if core not in self.parts:
            return
        xml = self.parts[core].decode("utf-8")
        for prefix in ("dc:creator", "cp:lastModifiedBy"):
            xml = re.sub(rf"(<{re.escape(prefix)}\b[^>]*>).*?(</{re.escape(prefix)}>)", rf"\g<1>{AUTHOR}\g<2>", xml, flags=re.S)
        for prefix in ("dcterms:created", "dcterms:modified"):
            xml = re.sub(rf"(<{re.escape(prefix)}\b[^>]*>).*?(</{re.escape(prefix)}>)", rf"\g<1>{FIXED_TIME}\g<2>", xml, flags=re.S)
        xml = re.sub(r"(<dc:description\b[^>]*>).*?(</dc:description>)", r"\g<1>\g<2>", xml, flags=re.S)
        self.parts[core] = xml.encode("utf-8")

    def bytes(self, *, store: bool = False) -> bytes:
        self.sanitize_core()
        entries = [Entry(name, payload, method=0 if store else 8) for name, payload in self.parts.items()]
        data = write_zip(entries)
        check_clean(data)
        return data


def resolve(source: str, target: str) -> str:
    base = source.split("/")[:-1] if "/" in source else []
    for segment in (target[1:] if target.startswith("/") else target).split("/"):
        if segment == "..":
            base.pop()
        elif segment and segment != ".":
            base.append(segment)
    return "/".join(base)


def check_clean(data: bytes) -> None:
    for name, payload, _, _, _ in read_zip(data)[0]:
        text = payload.decode("utf-8", "replace")
        for needle in FORBIDDEN:
            if needle in text:
                raise SystemExit(f"forbidden string {needle!r} inside part {name}")


def to_strict(data: bytes) -> bytes:
    """OOXML Strict: markup and officeDocument relationship namespaces move to purl.oclc.org/ooxml.
    Content types and the package relationships namespace stay as they are."""
    pkg = Package(data)
    for name, payload in list(pkg.parts.items()):
        if name.endswith(".xml") or name.endswith(".rels") or name == "[Content_Types].xml":
            text = payload.decode("utf-8")
            text = text.replace("http://schemas.openxmlformats.org/officeDocument/2006/relationships",
                                "http://purl.oclc.org/ooxml/officeDocument/relationships")
            for kind in ("wordprocessingml", "spreadsheetml", "presentationml", "drawingml"):
                text = text.replace(f"http://schemas.openxmlformats.org/{kind}/2006/",
                                    f"http://purl.oclc.org/ooxml/{kind}/")
            pkg.parts[name] = text.encode("utf-8")
    return pkg.bytes()


def tiny_png() -> bytes:
    def chunk(kind: bytes, body: bytes) -> bytes:
        return struct.pack(">I", len(body)) + kind + body + struct.pack(">I", zlib.crc32(kind + body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00")) + chunk(b"IEND", b""))


# --------------------------------------------------------------------------------------
# registry
# --------------------------------------------------------------------------------------
FILES: list[dict] = []


def emit(name: str, fmt: str, description: str, data: bytes, *, normalize: bool = True) -> None:
    # The libraries' own writer stamps entries with the current time; every container is re-emitted
    # with fixed timestamps so the same script always yields the same bytes (and job ids).
    if normalize and data[:2] == b"PK":
        data = rebuild(data)
    ext = {"docx": "docx", "xlsx": "xlsx", "pptx": "pptx", "cfb": "bin", "docm": "docm", "xlsm": "xlsm",
           "pptm": "pptm"}[fmt if fmt in ("cfb", "docm", "xlsm", "pptm") else fmt]
    path = os.path.join(OUT, f"{name}.{ext}")
    with open(path, "wb") as handle:
        handle.write(data)
    FILES.append({"file": os.path.basename(path), "format": fmt if fmt in ("docx", "xlsx", "pptx") else None,
                  "description": description})
    print(f"{len(data):>8}  {os.path.basename(path)}")


def docx_bytes(doc) -> bytes:
    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


def docx_metadata(doc) -> None:
    cp = doc.core_properties
    cp.author = AUTHOR
    cp.last_modified_by = AUTHOR
    cp.created = cp.modified = dt.datetime(2020, 1, 1)
    cp.comments = ""
    cp.subject = ""
    cp.keywords = ""
    cp.category = ""
    cp.content_status = ""


def clean_docx(data: bytes) -> bytes:
    """Drops what the old implementation's whitelist refuses: customXml and stylesWithEffects."""
    clean = Package(data)
    clean.drop_part_tree("word/document.xml", ("customXml", "stylesWithEffects"))
    clean.drop_prefix("customXml/")
    return clean.bytes()


def clean_xlsx(data: bytes) -> bytes:
    """openpyxl's absolute relationship targets are refused by the old reader; relative ones are not."""
    pkg = Package(data)
    pkg.relativize_all()
    return pkg.bytes()


def clean_pptx(data: bytes) -> bytes:
    """Drops what the old implementation refuses: printerSettings (.bin), presProps, viewProps,
    tableStyles, and p:defaultTextStyle (its DrawingML children are outside the namespaces the
    presentation part parser accepts)."""
    pkg = Package(data)
    pkg.drop_part_tree("ppt/presentation.xml", ("printerSettings", "presProps", "viewProps", "tableStyles"))
    pkg.drop_default("bin")
    xml = pkg.parts["ppt/presentation.xml"].decode("utf-8")
    xml = re.sub(r"<p:defaultTextStyle>.*?</p:defaultTextStyle>", "", xml, flags=re.S)
    pkg.parts["ppt/presentation.xml"] = xml.encode("utf-8")
    return pkg.bytes()


def run_in_paragraph(paragraph, text: str):
    return paragraph.add_run(text)


# --------------------------------------------------------------------------------------
# docx
# --------------------------------------------------------------------------------------


def gen_docx() -> None:
    # Raw library output, structure untouched, and the two relationships that make it refused, one at a time.
    doc = Document()
    doc.add_paragraph("Paragraph written by the stock python-docx template.")
    docx_metadata(doc)
    raw = docx_bytes(doc)
    emit("docx-raw-python-docx", "docx", "stock python-docx output (customXml + stylesWithEffects relationships, thumbnail)", raw)
    only_custom = Package(raw)
    only_custom.drop_part_tree("word/document.xml", ("stylesWithEffects",))
    emit("docx-styles-with-effects", "docx", "python-docx output with only the stylesWithEffects relationship kept (customXml removed)", only_custom.bytes())
    only_styles = Package(raw)
    only_styles.drop_part_tree("word/document.xml", ("customXml",))
    only_styles.drop_prefix("customXml/")
    emit("docx-custom-xml", "docx", "python-docx output with only the customXml relationship kept (stylesWithEffects removed)", only_styles.bytes())

    # Paragraphs with every kind of text.
    doc = Document()
    docx_metadata(doc)
    doc.add_paragraph()
    doc.add_paragraph(SAMPLE_TEXT["cjk"])
    doc.add_paragraph(SAMPLE_TEXT["emoji"])
    doc.add_paragraph(SAMPLE_TEXT["rtl"])
    doc.add_paragraph(SAMPLE_TEXT["combining"])
    p = doc.add_paragraph()
    run_in_paragraph(p, "run one ")
    run_in_paragraph(p, "run two")
    run_in_paragraph(p, "run three")
    p.add_run("   ")
    doc.add_paragraph("")
    p = doc.add_paragraph()
    node = parse_xml(f'<w:p {nsdecls("w")}><w:r><w:t xml:space="preserve">  keep  spaces  </w:t></w:r>'
                     f'<w:r><w:t>_entities: &amp; &lt; &gt; &quot; &apos; end</w:t></w:r>'
                     f'<w:r><w:t>numeric: &#x1F600; &#256; &#9;</w:t></w:r>'
                     f'<w:r><w:t><![CDATA[cdata <not parsed> text]]></w:t></w:r></w:p>')
    doc.element.body.insert(len(doc.element.body) - 1, node)
    emit("docx-text-kinds", "docx", "empty paragraphs, CJK, emoji (ZWJ, flag, skin tone), RTL, combining marks, multiple runs, xml:space, entities, numeric references, CDATA, literal tab", clean_docx(docx_bytes(doc)))

    # Tabs, line breaks, page break, carriage return.
    doc = Document()
    docx_metadata(doc)
    p = doc.add_paragraph()
    p.add_run("left")
    p.add_run().add_tab()
    p.add_run("middle")
    p.add_run().add_tab()
    p.add_run().add_tab()
    p.add_run("right")
    p = doc.add_paragraph()
    p.add_run("line one")
    p.add_run().add_break()
    p.add_run("line two")
    p.add_run().add_break(WD_BREAK.PAGE)
    p.add_run("after page break")
    p = doc.add_paragraph()
    p.add_run("before cr")
    p.add_run()._r.append(OxmlElement("w:cr"))
    p.add_run("after cr")
    p = doc.add_paragraph()
    p.add_run().add_tab()
    p.add_run().add_break()
    emit("docx-tab-break", "docx", "w:tab, w:br (text and page), w:cr, paragraph made of tabs and breaks only", clean_docx(docx_bytes(doc)))

    # Hyperlinks: external (needs a relationship) and internal anchor (no relationship).
    doc = Document()
    docx_metadata(doc)
    rid = doc.part.relate_to("https://example.com/", RT.HYPERLINK, is_external=True)
    p = doc.add_paragraph()
    p.add_run("see ")
    link = parse_xml(f'<w:hyperlink {nsdecls("w")} r:id="{rid}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:r><w:t>the external link</w:t></w:r></w:hyperlink>')
    p._p.append(link)
    p.add_run(" for more")
    emit("docx-hyperlink-external", "docx", "w:hyperlink with an external hyperlink relationship", clean_docx(docx_bytes(doc)))

    doc = Document()
    docx_metadata(doc)
    p = doc.add_paragraph()
    p.add_run("see ")
    p._p.append(parse_xml(f'<w:hyperlink {nsdecls("w")} w:anchor="target"><w:r><w:t>the internal link</w:t></w:r></w:hyperlink>'))
    p.add_run(" and ")
    p._p.append(parse_xml(f'<w:hyperlink {nsdecls("w")} w:anchor="target"><w:r><w:t>a second</w:t></w:r><w:r><w:t> continuation</w:t></w:r></w:hyperlink>'))
    doc.add_paragraph("target paragraph").runs[0]._r.insert(0, parse_xml(f'<w:bookmarkStart {nsdecls("w")} w:id="1" w:name="target"/>'))
    emit("docx-hyperlink-anchor", "docx", "w:hyperlink with w:anchor only (no relationship), two runs inside", clean_docx(docx_bytes(doc)))

    # Content control, revisions, hidden text, fields, symbols, numbering.
    doc = Document()
    docx_metadata(doc)
    doc.element.body.insert(len(doc.element.body) - 1, parse_xml(
        f'<w:sdt {nsdecls("w")}><w:sdtPr><w:alias w:val="Title"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>inside content control</w:t></w:r></w:p></w:sdtContent></w:sdt>'))
    doc.element.body.insert(len(doc.element.body) - 1, parse_xml(
        f'<w:p {nsdecls("w")}><w:r><w:t>kept </w:t></w:r>'
        f'<w:ins w:id="10" w:author="{AUTHOR}" w:date="{FIXED_TIME}"><w:r><w:t>inserted</w:t></w:r></w:ins>'
        f'<w:r><w:t> and </w:t></w:r>'
        f'<w:del w:id="11" w:author="{AUTHOR}" w:date="{FIXED_TIME}"><w:r><w:delText>deleted</w:delText></w:r></w:del>'
        f'<w:r><w:t> around</w:t></w:r></w:p>'))
    doc.element.body.insert(len(doc.element.body) - 1, parse_xml(
        f'<w:p {nsdecls("w")}><w:r><w:rPr><w:vanish/></w:rPr><w:t>hidden text</w:t></w:r><w:r><w:t>visible</w:t></w:r></w:p>'))
    doc.element.body.insert(len(doc.element.body) - 1, parse_xml(
        f'<w:p {nsdecls("w")}><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
        f'<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>7</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>'
        f'<w:r><w:sym w:font="Wingdings" w:char="F0FC"/><w:t> after symbol</w:t></w:r>'
        f'<w:r><w:noBreakHyphen/><w:t>a</w:t><w:softHyphen/><w:t>b</w:t></w:r></w:p>'))
    doc.add_paragraph("numbered item", style="List Number")
    doc.add_paragraph("second numbered item", style="List Number")
    doc.add_paragraph("bullet item", style="List Bullet")
    emit("docx-sdt-revisions-fields", "docx", "w:sdt, w:ins/w:del with delText, w:vanish, field instrText and result, w:sym, noBreakHyphen, softHyphen, list numbering", clean_docx(docx_bytes(doc)))

    # Tables, nested tables, empty cells.
    doc = Document()
    docx_metadata(doc)
    doc.add_paragraph("intro")
    table = doc.add_table(rows=2, cols=2)
    table.cell(0, 0).text = ""
    table.cell(0, 1).text = "top right"
    nested = table.cell(0, 1).add_table(rows=1, cols=2)
    nested.cell(0, 0).text = "nested a"
    nested.cell(0, 1).text = ""
    table.cell(0, 1).add_paragraph("after nested")
    table.cell(1, 0).text = "bottom left"
    table.cell(1, 1).text = "bottom right"
    doc.add_paragraph("outro")
    emit("docx-tables-nested", "docx", "table with empty cell and a nested table, paragraphs around", clean_docx(docx_bytes(doc)))

    # Header, footer, footnotes, endnotes, comments: none of their text should be extracted.
    doc = Document()
    docx_metadata(doc)
    section = doc.sections[0]
    section.header.paragraphs[0].text = "HEADER TEXT"
    section.footer.paragraphs[0].text = "FOOTER TEXT"
    doc.add_paragraph("body paragraph one")
    doc.add_paragraph("body paragraph two")
    body = doc.element.body
    first, second = body[0], body[1]
    first.insert(0, parse_xml(f'<w:commentRangeStart {nsdecls("w")} w:id="1"/>'))
    first.xpath("./w:r")[0].addnext(parse_xml(f'<w:commentRangeEnd {nsdecls("w")} w:id="1"/>'))
    first.xpath("./w:commentRangeEnd")[0].addnext(parse_xml(f'<w:r {nsdecls("w")}><w:commentReference w:id="1"/></w:r>'))
    first.xpath("./w:r")[0].append(parse_xml(f'<w:footnoteReference {nsdecls("w")} w:id="2"/>'))
    second.xpath("./w:r")[0].append(parse_xml(f'<w:endnoteReference {nsdecls("w")} w:id="3"/>'))
    pkg = Package(docx_bytes(doc))
    pkg.add("word/footnotes.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:footnotes {nsdecls("w")}><w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>'
        f'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
        f'<w:footnote w:id="2"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:footnoteRef/></w:r><w:r><w:t> FOOTNOTE TEXT</w:t></w:r></w:p></w:footnote>'
        '</w:footnotes>').encode("utf-8"))
    pkg.add("word/endnotes.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:endnotes {nsdecls("w")}><w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>'
        f'<w:endnote w:id="3"><w:p><w:r><w:endnoteRef/></w:r><w:r><w:t> ENDNOTE TEXT</w:t></w:r></w:p></w:endnote>'
        '</w:endnotes>').encode("utf-8"))
    pkg.add("word/comments.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:comments {nsdecls("w")}><w:comment w:id="1" w:author="{AUTHOR}" w:date="{FIXED_TIME}" w:initials="MP">'
        f'<w:p><w:pPr><w:pStyle w:val="CommentText"/></w:pPr><w:r><w:annotationRef/></w:r><w:r><w:t>COMMENT TEXT</w:t></w:r></w:p></w:comment>'
        '</w:comments>').encode("utf-8"))
    pkg.add_override("word/footnotes.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.footnotes+xml")
    pkg.add_override("word/endnotes.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.endnotes+xml")
    pkg.add_override("word/comments.xml", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml")
    pkg.add_relationship("word/document.xml", "rIdFootnotes", "footnotes", "footnotes.xml")
    pkg.add_relationship("word/document.xml", "rIdEndnotes", "endnotes", "endnotes.xml")
    pkg.add_relationship("word/document.xml", "rIdComments", "comments", "comments.xml")
    emit("docx-header-footer-notes-comments", "docx", "header, footer, footnote, endnote, comment parts with text; body references them", clean_docx(pkg.bytes()))

    # Empty document.
    doc = Document()
    docx_metadata(doc)
    emit("docx-empty", "docx", "python-docx default document, no text", clean_docx(docx_bytes(doc)))

    # Picture with text before and after, plus DrawingML text inside the drawing.
    doc = Document()
    docx_metadata(doc)
    p = doc.add_paragraph()
    p.add_run("before picture ")
    p.add_run().add_picture(io.BytesIO(tiny_png()), width=Inches(0.1))
    p.add_run(" after picture")
    p._p.xpath("./w:r")[1].append(parse_xml(
        f'<w:drawing {nsdecls("w", "wp", "a")}><wp:inline distT="0" distB="0" distL="0" distR="0">'
        f'<wp:extent cx="1" cy="1"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<a:p><a:r><a:t>DRAWINGML TEXT</a:t></a:r></a:p></a:graphicData></a:graphic></wp:inline></w:drawing>'))
    doc.add_paragraph("last paragraph")
    emit("docx-picture", "docx", "inline picture between runs, a second drawing with DrawingML text, media part", clean_docx(docx_bytes(doc)))

    # Truncation at 48 KiB, cut points on multi-byte characters.
    budget = 48 * 1024
    for label, fill, tail in (("emoji-fit", budget - 4, "🙂🙂🙂"), ("emoji-cut", budget - 3, "🙂🙂🙂"),
                              ("cjk-fit", budget - 3, "世世世"), ("cjk-cut", budget - 2, "世世世"),
                              ("exhausted", budget, "after")):
        doc = Document()
        docx_metadata(doc)
        doc.add_paragraph("a" * fill)
        doc.add_paragraph(tail)
        doc.add_paragraph("never seen")
        emit(f"docx-truncate-{label}", "docx", f"48 KiB text budget: first paragraph takes {fill} bytes, next is {tail!r}", clean_docx(docx_bytes(doc)))
    for label, fill, tail in (("inline-emoji-fit", budget - 4, "🙂🙂"), ("inline-cjk-fit", budget - 3, "世世"),
                              ("inline-cjk-cut", budget - 2, "世世")):
        doc = Document()
        docx_metadata(doc)
        doc.add_paragraph("a" * fill + tail)
        doc.add_paragraph("never seen")
        emit(f"docx-truncate-{label}", "docx", f"48 KiB text budget inside one paragraph: {fill} one-byte characters then {tail!r}", clean_docx(docx_bytes(doc)))
    doc = Document()
    docx_metadata(doc)
    for index in range(1032):
        doc.add_paragraph(f"p{index}")
    emit("docx-truncate-1032-paragraphs", "docx", "1032 short paragraphs: segment limit of 1024", clean_docx(docx_bytes(doc)))

    # Container-level variants of a small valid document.
    base = clean_docx(docx_bytes(Document()))
    pkg = Package(base)
    pkg.add("word/document.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:document {nsdecls("w")}><w:body><w:p><w:r><w:t xml:space="preserve">line one&#13;&#10;line two&#13;line three</w:t></w:r>'
        f'<w:r><w:t> after</w:t></w:r></w:p></w:body></w:document>').encode("utf-8"))
    emit("docx-crlf-in-text", "docx", "character references CR LF and CR inside w:t (XML line-end normalization)", pkg.bytes())
    pkg = Package(base)
    pkg.add("word/document.xml", b"\xef\xbb\xbf" + (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:document {nsdecls("w")}><w:body><w:p><w:r><w:t>after a UTF-8 BOM</w:t></w:r></w:p></w:body></w:document>').encode("utf-8"))
    emit("docx-utf8-bom", "docx", "word/document.xml begins with a UTF-8 BOM", pkg.bytes())
    pkg = Package(base)
    pkg.add("word/document.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        f'<w:document {nsdecls("w")}><w:body><w:p><w:r><w:t>utf-16 text</w:t></w:r></w:p></w:body></w:document>').encode("utf-16-le"))
    pkg.parts["word/document.xml"] = b"\xff\xfe" + pkg.parts["word/document.xml"]
    emit("docx-utf16-part", "docx", "word/document.xml encoded as UTF-16 with BOM", pkg.bytes())
    pkg = Package(base)
    pkg.add("word/document.xml", (
        '<?xml version="1.0" encoding="ISO-8859-1"?>\n'
        f'<w:document {nsdecls("w")}><w:body><w:p><w:r><w:t>latin-1 declared</w:t></w:r></w:p></w:body></w:document>').encode("utf-8"))
    emit("docx-latin1-declared", "docx", "word/document.xml declares encoding ISO-8859-1", pkg.bytes())
    pkg = Package(base)
    pkg.add("word/document.xml", (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        f'<!DOCTYPE w:document><w:document {nsdecls("w")}><w:body><w:p><w:r><w:t>after a doctype</w:t></w:r></w:p></w:body></w:document>').encode("utf-8"))
    emit("docx-doctype", "docx", "word/document.xml carries a DOCTYPE declaration", pkg.bytes())

    text_doc = clean_docx(docx_bytes(_simple_doc("stored entry text")))
    emit("docx-store-only", "docx", "valid document, every ZIP entry STORED", rebuild(text_doc, store=True))
    emit("docx-data-descriptors", "docx", "valid document, every entry written with a data descriptor (flag 0x8)", rebuild(text_doc, descriptor=True))
    emit("docx-zip-comment", "docx", "valid document with a ZIP archive comment", rebuild(text_doc, comment=b"corpus archive comment"))
    emit("docx-encrypted-entry-flag", "docx", "valid document whose [Content_Types].xml entry has the encrypted flag (0x1)", rebuild(text_doc, flags={"[Content_Types].xml": 0x1}), normalize=False)

    # Non-English part names.
    with_media = Package(text_doc)
    with_media.add("word/media/\u56f3\u8868.png", tiny_png())
    with_media.add_default("png", "image/png")
    with_media.add_relationship("word/document.xml", "rIdPic1", "image", "media/\u56f3\u8868.png")
    emit("docx-nonenglish-part-name", "docx", "image part named word/media/图表.png (NFC, UTF-8 flag)", with_media.bytes())
    media = with_media.bytes()
    emit("docx-nonenglish-part-name-nfd", "docx", "image part named word/media/xe\u0301.png (not NFC, UTF-8 flag)",
         rebuild(media, names={"word/media/\u56f3\u8868.png": ("word/media/xe\u0301.png", True)}))
    emit("docx-nonenglish-part-name-no-utf8-flag", "docx", "image part named word/media/图表.png whose name bytes are UTF-8 but the UTF-8 flag is not set",
         rebuild(media, names={"word/media/\u56f3\u8868.png": ("word/media/\u56f3\u8868.png", False)}))

    # Macro-enabled, embedded object, Strict.
    macro = Package(text_doc)
    macro.add("word/vbaProject.bin", b"vba project placeholder")
    macro.add_default("bin", "application/vnd.ms-office.vbaProject")
    xml = macro.parts["[Content_Types].xml"].decode("utf-8").replace(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml",
        "application/vnd.ms-word.document.macroEnabled.main+xml")
    macro.parts["[Content_Types].xml"] = xml.encode("utf-8")
    macro.add_relationship("word/document.xml", "rIdVba", "vbaProject", "vbaProject.bin")
    emit("docm-macro", "docm", "macro-enabled main document content type plus vbaProject.bin", macro.bytes())

    embedded = Package(text_doc)
    embedded.add("word/embeddings/oleObject1.bin", b"ole object placeholder")
    embedded.add_relationship("word/document.xml", "rIdOle", "oleObject", "embeddings/oleObject1.bin")
    xml = embedded.parts["word/document.xml"].decode("utf-8").replace(
        "</w:body>", '<w:p><w:r><w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="x" r:id="rIdOle" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/></w:object></w:r></w:p></w:body>')
    embedded.parts["word/document.xml"] = xml.encode("utf-8")
    emit("docx-embedded-ole", "docx", "embedded OLE object part, oleObject relationship and w:object/o:OLEObject in the body", embedded.bytes())
    emit("docx-strict", "docx", "OOXML Strict namespaces and content types", to_strict(text_doc))

    # Encrypted package (ECMA-376 agile) through msoffcrypto-tool.
    try:
        import msoffcrypto
        src = io.BytesIO(text_doc)
        dst = io.BytesIO()
        office = msoffcrypto.OfficeFile(src)
        office.encrypt("MagicPot", dst)
        emit("docx-encrypted-agile", "cfb", "ECMA-376 agile encryption of a valid document (OLE compound file)", dst.getvalue())
    except Exception as error:  # reported verbatim by the caller
        print(f"encryption unavailable: {error!r}")


def _simple_doc(text: str) -> Document:
    doc = Document()
    docx_metadata(doc)
    doc.add_paragraph(text)
    return doc


# --------------------------------------------------------------------------------------
# xlsx
# --------------------------------------------------------------------------------------

SHEET_CT = "application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"


def xlsx_bytes(wb) -> bytes:
    wb.properties.creator = AUTHOR
    wb.properties.lastModifiedBy = AUTHOR
    wb.properties.created = wb.properties.modified = dt.datetime(2020, 1, 1)
    wb.properties.title = wb.properties.subject = wb.properties.description = ""
    buf = io.BytesIO()
    wb.save(buf)
    # openpyxl stamps `modified` with the save time on its way out; the fixed values are restored here.
    return Package(buf.getvalue()).bytes()


def gen_xlsx() -> None:
    wb = Workbook()
    wb.active["A1"] = "stock openpyxl output"
    emit("xlsx-raw-openpyxl", "xlsx", "stock openpyxl output (absolute relationship targets)", xlsx_bytes(wb))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = SAMPLE_TEXT["cjk"]
    ws["B2"] = SAMPLE_TEXT["emoji"]
    ws["C3"] = SAMPLE_TEXT["rtl"]
    ws["D4"] = "  padded  "
    ws["E5"] = ""
    emit("xlsx-shared-strings", "xlsx", "plain shared strings with CJK, emoji, RTL, padding, one empty string", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = CellRichText([TextBlock(InlineFont(b=True, color="FF0000"), "bold "), "plain ", TextBlock(InlineFont(i=True), "italic")])
    ws["A2"] = CellRichText("whole cell as one rich run")
    ws["A3"] = CellRichText([TextBlock(InlineFont(rFont="Arial"), "font"), TextBlock(InlineFont(sz=20), " sized")])
    emit("xlsx-rich-shared-strings", "xlsx", "shared strings made of several formatted runs", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = "placeholder"
    data = xlsx_bytes(wb)
    pkg = Package(data)
    pkg.relativize_all()
    pkg.drop_part_tree("xl/workbook.xml", ("sharedStrings",))
    pkg.add("xl/worksheets/sheet1.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        '<row r="1"><c r="A1" t="inlineStr"><is><t>inline plain</t></is></c>'
        '<c r="B1" t="inlineStr"><is><r><rPr><b/></rPr><t>inline </t></r><r><t>rich</t></r></is></c>'
        '<c r="C1" t="inlineStr"><is><t xml:space="preserve">  spaced  </t></is></c>'
        '<c r="D1" t="inlineStr"><is><t></t></is></c>'
        '<c r="E1" t="inlineStr"><is><t><![CDATA[cdata inline]]></t></is></c>'
        '</row></sheetData></worksheet>').encode("utf-8"))
    emit("xlsx-inline-strings", "xlsx", "inline strings: plain, rich (is/r), xml:space, empty, CDATA; no sharedStrings part", pkg.bytes())

    wb = Workbook()
    ws = wb.active
    ws["A1"] = 42
    ws["A2"] = -7
    ws["A3"] = 0.1 + 0.2
    ws["A4"] = 1e21
    ws["A5"] = 12345678901234567890
    ws["A6"] = 0.05
    ws["A6"].number_format = "0.00%"
    ws["A7"] = 1234.5
    ws["A7"].number_format = '#,##0.00\\ "€"'
    ws["A8"] = 3
    ws["A8"].number_format = "0.00"
    data = xlsx_bytes(wb)
    pkg = Package(data)
    pkg.relativize_all()
    xml = pkg.parts["xl/worksheets/sheet1.xml"].decode("utf-8")
    xml = xml.replace("</sheetData>", (
        '<row r="9"><c r="A9"><v>1.10</v></c><c r="B9"><v>1E3</v></c><c r="C9"><v>+.5</v></c><c r="D9"><v>5.</v></c>'
        '<c r="E9"><v>0.30000000000000004</v></c><c r="F9"><v>007</v></c><c r="G9"><v>-0</v></c><c r="H9"><v>1e2</v></c>'
        '<c r="I9"><v> </v></c><c r="J9"><v>NaN</v></c><c r="K9"><v>Infinity</v></c></row></sheetData>'))
    pkg.parts["xl/worksheets/sheet1.xml"] = xml.encode("utf-8")
    emit("xlsx-numbers", "xlsx", "numbers as openpyxl writes them (percent and currency formats) plus hand-written literals 1.10, 1E3, +.5, 5., 007, -0, 1e2, blank, NaN, Infinity", pkg.bytes())

    wb = Workbook()
    wb.iso_dates = True
    ws = wb.active
    ws["A1"] = dt.date(2023, 1, 15)
    ws["A2"] = dt.datetime(2023, 1, 15, 12, 30, 0)
    ws["A3"] = dt.datetime(2023, 1, 15, 12, 30, 0, 123456)
    ws["A4"] = dt.time(13, 45)
    emit("xlsx-dates-iso", "xlsx", "date, datetime with microseconds, time, written as ISO strings (t=d)", clean_xlsx(xlsx_bytes(wb)))
    wb = Workbook()
    ws = wb.active
    ws["A1"] = dt.date(2023, 1, 15)
    ws["A1"].number_format = "yyyy-mm-dd"
    ws["A2"] = dt.datetime(2023, 1, 15, 12, 30, 0)
    ws["A2"].number_format = "yyyy-mm-dd hh:mm"
    ws["A3"] = dt.time(13, 45)
    ws["A3"].number_format = "hh:mm:ss"
    emit("xlsx-dates-serial", "xlsx", "date, datetime and time stored as serial numbers with display formats", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = True
    ws["A2"] = False
    for index, code in enumerate(("#DIV/0!", "#N/A", "#NAME?", "#NULL!", "#NUM!", "#REF!", "#VALUE!"), start=1):
        ws.cell(row=3, column=index, value=code)
    emit("xlsx-bool-errors", "xlsx", "boolean cells and every error literal", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = 1
    ws["A2"] = 2
    ws["A3"] = "=A1+A2"
    ws["B1"] = "=CONCATENATE(\"a\",\"b\")"
    ws["C1"] = "=A1*10"
    data = xlsx_bytes(wb)
    pkg = Package(data)
    xml = pkg.parts["xl/worksheets/sheet1.xml"].decode("utf-8")
    xml = re.sub(r"<c r=\"A3\"[^>]*>.*?</c>", '<c r="A3"><f>A1+A2</f><v>3</v></c>', xml, flags=re.S)
    xml = re.sub(r"<c r=\"B1\"[^>]*>.*?</c>", '<c r="B1" t="str"><f>CONCATENATE(&quot;a&quot;,&quot;b&quot;)</f><v>ab</v></c>', xml, flags=re.S)
    xml = re.sub(r"<c r=\"C1\"[^>]*>.*?</c>", '<c r="C1"><f>A1*10</f><v></v></c>', xml, flags=re.S)
    xml = xml.replace("</sheetData>", (
        '<row r="5"><c r="A5"><f t="shared" ref="A5:A6" si="0">A1+1</f><v>2</v></c>'
        '<c r="A6"><f t="shared" si="0"/><v>3</v></c>'
        '<c r="B5"><f t="array" ref="B5:B6">A1*A2</f><v>2</v></c>'
        '<c r="C5"><f>SUM(A1:A2)</f></c>'
        '<c r="D5"><f>NONEXISTENT()</f><v>#NAME?</v></c>'
        '<c r="E5" t="b"><f>A1=1</f><v>1</v></c>'
        '<c r="F5" t="e"><f>1/0</f><v>#DIV/0!</v></c>'
        '</row></sheetData>'))
    pkg.parts["xl/worksheets/sheet1.xml"] = xml.encode("utf-8")
    pkg.add("xl/calcChain.xml", ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
                                 '<calcChain xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                                 '<c r="A3" i="1"/><c r="B1" i="1" t="str"/></calcChain>').encode("utf-8"))
    pkg.add_override("xl/calcChain.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.calcChain+xml")
    pkg.add_relationship("xl/workbook.xml", "rIdCalc", "calcChain", "calcChain.xml")
    pkg.relativize_all()
    emit("xlsx-formulas", "xlsx", "formulas with cached numeric/string results, empty cached value, shared and array formulas, boolean and error results, calcChain part", pkg.bytes())

    wb = Workbook()
    ws = wb.active
    ws["A1"] = "merged top left"
    ws.merge_cells("A1:B2")
    ws["C1"] = "beside"
    ws.merge_cells(start_row=3, start_column=1, end_row=3, end_column=4)
    emit("xlsx-merged-cells", "xlsx", "merged ranges, value only in the top-left cell, one merged range without any value", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    first = wb.active
    first.title = "Visible"
    first["A1"] = "visible sheet"
    hidden = wb.create_sheet("Hidden")
    hidden["A1"] = "hidden sheet text"
    hidden.sheet_state = "hidden"
    very = wb.create_sheet("VeryHidden")
    very["A1"] = "very hidden sheet text"
    very.sheet_state = "veryHidden"
    emit("xlsx-hidden-sheets", "xlsx", "hidden and veryHidden worksheets between visible ones", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    wb.create_sheet("Second").title = "Second"
    wb.move_sheet("Second", offset=-1)
    sheets = wb.worksheets
    sheets[0]["A1"] = "first in order"
    sheets[1]["A1"] = "second in order"
    third = wb.create_sheet("Third")
    third["A1"] = "third in order"
    emit("xlsx-multi-sheets", "xlsx", "three sheets; workbook order differs from part numbering", clean_xlsx(xlsx_bytes(wb)))

    wb = Workbook()
    ws = wb.active
    ws["A1"] = "text"
    ws["A1"].comment = Comment("comment body text", AUTHOR)
    data = clean_xlsx(xlsx_bytes(wb))
    emit("xlsx-comments-vml", "xlsx", "cell comment with its legacy VML drawing part", data)
    pkg = Package(data)
    pkg.drop_part_tree("xl/worksheets/sheet1.xml", ("vmlDrawing",))
    xml = pkg.parts["xl/worksheets/sheet1.xml"].decode("utf-8")
    xml = re.sub(r"<legacyDrawing[^>]*/>", "", xml)
    pkg.parts["xl/worksheets/sheet1.xml"] = xml.encode("utf-8")
    emit("xlsx-comments", "xlsx", "cell comment part (allowed relationship type), VML drawing removed", pkg.bytes())

    wb = Workbook()
    ws = wb.active
    ws["A1"] = "text"
    data = xlsx_bytes(wb)
    pkg = Package(data)
    pkg.add("xl/worksheets/sheet1.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>'
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"/><c r="C1"><v></v></c><c r="D1"><v/></c>'
        '<c r="E1" t="s"><v>1</v></c><c r="F1" t="str"><v></v></c><c r="G1" s="1"/>'
        '<c r="H1" t="s"><v>2</v></c></row></sheetData></worksheet>').encode("utf-8"))
    pkg.add("xl/sharedStrings.xml", (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">'
        '<si><t>shared with text</t></si><si><t></t></si><si><t xml:space="preserve">  </t></si></sst>').encode("utf-8"))
    pkg.add_override("xl/sharedStrings.xml", "application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml")
    pkg.add_relationship("xl/workbook.xml", "rIdShared", "sharedStrings", "sharedStrings.xml")
    pkg.relativize_all()
    emit("xlsx-empty-values", "xlsx", "empty cells: no v, empty v, self-closing v, shared string that is empty or spaces, empty str, styled only", pkg.bytes())

    # openpyxl caps a cell at 32767 characters, so the budget is spread over two cells.
    budget = 48 * 1024
    first = 30000
    for label, second, tail in (("emoji-fit", budget - first - 4, "🙂🙂🙂"), ("emoji-cut", budget - first - 3, "🙂🙂🙂"),
                                ("cjk-fit", budget - first - 3, "世世"), ("cjk-cut", budget - first - 2, "世世")):
        wb = Workbook()
        ws = wb.active
        ws["A1"] = "a" * first
        ws["A2"] = "a" * second
        ws["A3"] = tail
        ws["A4"] = "never seen"
        emit(f"xlsx-truncate-{label}", "xlsx", f"48 KiB text budget: two cells of {first} and {second} bytes, next is {tail!r}", clean_xlsx(xlsx_bytes(wb)))

    text_book = clean_xlsx(xlsx_bytes(_simple_book("stored entry text")))
    with_media = Package(text_book)
    with_media.add("xl/media/\u56f3\u8868.png", tiny_png())
    with_media.add_default("png", "image/png")
    emit("xlsx-nonenglish-part-name", "xlsx", "image part named xl/media/图表.png (NFC, UTF-8 flag)", with_media.bytes())
    emit("xlsx-nonenglish-part-name-nfd", "xlsx", "image part named xl/media/xe\u0301.png (not NFC)", rebuild(
        with_media.bytes(), names={"xl/media/\u56f3\u8868.png": ("xl/media/xe\u0301.png", True)}))

    macro = Package(text_book)
    xml = macro.parts["[Content_Types].xml"].decode("utf-8").replace(
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml",
        "application/vnd.ms-excel.sheet.macroEnabled.main+xml")
    macro.parts["[Content_Types].xml"] = xml.encode("utf-8")
    emit("xlsm-macro", "xlsm", "macro-enabled workbook content type", macro.bytes())
    embedded = Package(text_book)
    embedded.add("xl/embeddings/oleObject1.bin", b"ole object placeholder")
    embedded.add_relationship("xl/worksheets/sheet1.xml", "rIdOle", "oleObject", "../embeddings/oleObject1.bin")
    emit("xlsx-embedded-ole", "xlsx", "embedded OLE object part with an oleObject relationship from the sheet", embedded.bytes())
    emit("xlsx-strict", "xlsx", "OOXML Strict namespaces and content types", to_strict(text_book))
    emit("xlsx-data-descriptors", "xlsx", "valid workbook, every entry written with a data descriptor", rebuild(text_book, descriptor=True))


def _simple_book(text: str) -> Workbook:
    wb = Workbook()
    wb.active["A1"] = text
    return wb


# --------------------------------------------------------------------------------------
# pptx
# --------------------------------------------------------------------------------------


def pptx_bytes(prs) -> bytes:
    cp = prs.core_properties
    cp.author = AUTHOR
    cp.last_modified_by = AUTHOR
    cp.created = cp.modified = dt.datetime(2020, 1, 1)
    cp.title = cp.subject = cp.comments = cp.keywords = cp.category = ""
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def add_text(slide, left, top, width, height, paragraphs: list[list[str]]):
    box = slide.shapes.add_textbox(PptInches(left), PptInches(top), PptInches(width), PptInches(height))
    frame = box.text_frame
    for index, runs in enumerate(paragraphs):
        paragraph = frame.paragraphs[0] if index == 0 else frame.add_paragraph()
        for run in runs:
            paragraph.add_run().text = run
    return box


def gen_pptx() -> None:
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    slide.shapes.add_textbox(PptInches(1), PptInches(1), PptInches(4), PptInches(1)).text_frame.text = "stock python-pptx output"
    raw = pptx_bytes(prs)
    emit("pptx-raw-python-pptx", "pptx", "stock python-pptx output (printerSettings .bin, presProps, viewProps, tableStyles, p:defaultTextStyle)", raw)
    default_style_kept = Package(raw)
    default_style_kept.drop_part_tree("ppt/presentation.xml", ("printerSettings", "presProps", "viewProps", "tableStyles"))
    default_style_kept.drop_default("bin")
    emit("pptx-default-text-style", "pptx", "python-pptx output with printerSettings, presProps, viewProps and tableStyles removed; p:defaultTextStyle kept", default_style_kept.bytes())

    prs = Presentation()
    first = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(first, 1, 1, 6, 2, [["first paragraph"], ["second ", "paragraph ", "three runs"], [], ["   padded   "], [SAMPLE_TEXT["cjk"]], [SAMPLE_TEXT["emoji"]], [SAMPLE_TEXT["rtl"]]])
    add_text(first, 1, 4, 6, 1, [["second box"]])
    second = prs.slides.add_slide(prs.slide_layouts[6])
    box = add_text(second, 1, 1, 6, 3, [["line one"]])
    paragraph = box.text_frame.paragraphs[0]
    paragraph.add_line_break()
    paragraph.add_run().text = "line two"
    box.text_frame.add_paragraph()._p.append(parse_xml(
        '<a:fld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" id="{%s}" type="slidenum"><a:rPr lang="en-US"/><a:t>2</a:t></a:fld>'
        % "5F3E1A2B-0000-4000-8000-000000000001"))
    emit("pptx-text-boxes", "pptx", "two slides, several text boxes, multi-run paragraphs, empty and padded paragraphs, CJK/emoji/RTL, a:br inside a paragraph, a:fld", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    outer = slide.shapes.add_group_shape()
    add_text(slide, 0.5, 0.5, 2, 0.5, [["before group"]])
    outer.shapes.add_textbox(PptInches(1), PptInches(1), PptInches(3), PptInches(0.5)).text_frame.text = "group text one"
    inner = outer.shapes.add_group_shape()
    inner.shapes.add_textbox(PptInches(1), PptInches(2), PptInches(3), PptInches(0.5)).text_frame.text = "nested group text"
    outer.shapes.add_textbox(PptInches(1), PptInches(3), PptInches(3), PptInches(0.5)).text_frame.text = "group text two"
    add_text(slide, 0.5, 4, 2, 0.5, [["after group"]])
    emit("pptx-group-nested", "pptx", "group shape with text boxes and a nested group, text boxes around it", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    table = slide.shapes.add_table(2, 2, PptInches(1), PptInches(1), PptInches(6), PptInches(2)).table
    table.cell(0, 0).text = "table cell 0,0"
    table.cell(1, 1).text = "table cell 1,1"
    emit("pptx-table-only", "pptx", "a table as the only shape on the slide", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(slide, 1, 1, 6, 1, [["slide text"]])
    slide.notes_slide.notes_text_frame.text = "notes text that must not be extracted"
    slide2 = prs.slides.add_slide(prs.slide_layouts[0])
    slide2.shapes.title.text = "title placeholder"
    emit("pptx-notes-master-layout", "pptx", "notes slide with text, title placeholder on a layout whose master and layout carry text", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    layout_order = [prs.slide_layouts[6]] * 3
    for index, layout in enumerate(layout_order, start=1):
        slide = prs.slides.add_slide(layout)
        add_text(slide, 1, 1, 6, 1, [[f"slide number {index}"]])
    # Reorder the sldIdLst so the third slide comes first.
    sld_id_lst = prs.part._element.xpath("./p:sldIdLst")[0]
    ids = list(sld_id_lst)
    sld_id_lst.remove(ids[2])
    sld_id_lst.insert(0, ids[2])
    emit("pptx-slide-order", "pptx", "three slides, sldIdLst order differs from slide part numbering", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    box = add_text(slide, 1, 1, 6, 1, [["visit ", "the link", " now"]])
    box.text_frame.paragraphs[0].runs[1].hyperlink.address = "https://example.com/"
    emit("pptx-hyperlink", "pptx", "run with an external hyperlink (hyperlink relationship in the slide)", clean_pptx(pptx_bytes(prs)))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(slide, 1, 5, 6, 1, [["caption under the chart"]])
    chart_data = CategoryChartData()
    chart_data.categories = ["a", "b"]
    chart_data.add_series("series", (1, 2))
    slide.shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, PptInches(1), PptInches(1), PptInches(6), PptInches(4), chart_data)
    chart_deck = Package(pptx_bytes(prs))
    # The chart carries an embedded workbook written by openpyxl; fix its core properties too.
    for part in [name for name in chart_deck.parts if name.startswith("ppt/embeddings/") and name.endswith(".xlsx")]:
        embedded = Package(chart_deck.parts[part])
        chart_deck.parts[part] = embedded.bytes()
    emit("pptx-chart", "pptx", "chart part (chart relationship type) with a text box beside it", clean_pptx(chart_deck.bytes()))

    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(slide, 1, 4, 6, 1, [["text under the picture"]])
    slide.shapes.add_picture(io.BytesIO(tiny_png()), PptInches(1), PptInches(1), PptInches(1), PptInches(1))
    emit("pptx-picture", "pptx", "picture shape (image relationship) with a text box", clean_pptx(pptx_bytes(prs)))

    budget = 48 * 1024
    for label, fill, tail in (("emoji-fit", budget - 4, "🙂🙂🙂"), ("emoji-cut", budget - 3, "🙂🙂🙂"), ("cjk-cut", budget - 2, "世世")):
        prs = Presentation()
        slide = prs.slides.add_slide(prs.slide_layouts[6])
        add_text(slide, 1, 1, 8, 5, [["a" * fill], [tail], ["never seen"]])
        emit(f"pptx-truncate-{label}", "pptx", f"48 KiB text budget: first paragraph takes {fill} bytes, next is {tail!r}", clean_pptx(pptx_bytes(prs)))
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(slide, 1, 1, 8, 5, [[f"p{index}"] for index in range(1100)])
    slide2 = prs.slides.add_slide(prs.slide_layouts[6])
    add_text(slide2, 1, 1, 8, 5, [["second slide text"]])
    emit("pptx-truncate-1100-paragraphs", "pptx", "1100 one-word paragraphs in one shape (segment limit 1024), a second slide", clean_pptx(pptx_bytes(prs)))

    text_deck = clean_pptx(pptx_bytes(_simple_deck("stored entry text")))
    emit("pptx-store-only", "pptx", "valid deck, every ZIP entry STORED", rebuild(text_deck, store=True))
    with_media = Package(text_deck)
    with_media.add("ppt/media/\u56f3\u8868.png", tiny_png())
    with_media.add_default("png", "image/png")
    emit("pptx-nonenglish-part-name", "pptx", "image part named ppt/media/图表.png (NFC, UTF-8 flag)", with_media.bytes())
    emit("pptx-nonenglish-part-name-nfd", "pptx", "image part named ppt/media/xe\u0301.png (not NFC)", rebuild(
        with_media.bytes(), names={"ppt/media/\u56f3\u8868.png": ("ppt/media/xe\u0301.png", True)}))

    macro = Package(text_deck)
    xml = macro.parts["[Content_Types].xml"].decode("utf-8").replace(
        "application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml",
        "application/vnd.ms-powerpoint.macroEnabled.main+xml")
    macro.parts["[Content_Types].xml"] = xml.encode("utf-8")
    emit("pptm-macro", "pptm", "macro-enabled presentation content type", macro.bytes())
    embedded = Package(text_deck)
    embedded.add("ppt/embeddings/oleObject1.bin", b"ole object placeholder")
    embedded.add_relationship("ppt/slides/slide1.xml", "rIdOle", "oleObject", "../embeddings/oleObject1.bin")
    emit("pptx-embedded-ole", "pptx", "embedded OLE object part with an oleObject relationship from the slide", embedded.bytes())
    emit("pptx-strict", "pptx", "OOXML Strict namespaces and content types", to_strict(text_deck))
    emit("pptx-data-descriptors", "pptx", "valid deck, every entry written with a data descriptor", rebuild(text_deck, descriptor=True))


def _simple_deck(text: str) -> Presentation:
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[6])
    slide.shapes.add_textbox(PptInches(1), PptInches(1), PptInches(4), PptInches(1)).text_frame.text = text
    return prs


if __name__ == "__main__":
    gen_docx()
    gen_xlsx()
    gen_pptx()
    with open(os.path.join(OUT, "index.json"), "w", encoding="utf-8") as handle:
        json.dump(FILES, handle, indent=1, ensure_ascii=False)
    print(f"{len(FILES)} files")
