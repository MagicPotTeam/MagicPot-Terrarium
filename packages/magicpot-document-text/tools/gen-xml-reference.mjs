// Generates tests/data/xml-reference.json: what the LEGACY `parseBoundedXml` does with a broad
// set of XML documents (accept/reject, the failure code, and every event it reports).
//   node --no-warnings --import ./tools/ts-loader.mjs tools/gen-xml-reference.mjs
import { writeFileSync } from 'node:fs'
import { parseBoundedXml } from '../../app/src/main/agentLocalFiles/documents/zipXmlReader.ts'

const encoder = new TextEncoder()
const bytes = (text) => encoder.encode(text)
const utf16 = (units) => String.fromCharCode(...units)

function cases() {
  const list = []
  const text = (name, input) => list.push({ name, input })
  const raw = (name, input) => list.push({ name, input: Uint8Array.from(input) })

  // --- entities ---------------------------------------------------------------------------
  text('entities named', '<a>&amp;&lt;&gt;&quot;&apos;&amp;X</a>')
  text('entities undefined', '<a>&undefined;&nbsp;&AMP;&a:b;&toString;&__proto__;</a>')
  text('entity empty and bare ampersand', '<a>&;&amp&x;</a>')
  text('entity numeric decimal', '<a>&#65;&#00065;&#10;&#9;&#13;&#32;</a>')
  text('entity numeric hex', '<a>&#x41;&#X41;&#x00041;&#x1F600;&#x10FFFF;&#x10ffff;</a>')
  text('entity numeric out of range', '<a>&#0;&#x0;&#xD800;&#xDBFF;&#xDC00;&#xDFFF;&#xFFFE;&#xFFFF;&#x110000;&#xFFFFFFFFFF;&#99999999999;</a>')
  text('entity numeric malformed', '<a>&#;&##35;&#x;&#xG;&#x1p;&#-1;&#1.5;&# 35;&#x 35;</a>')
  text('entity in attribute', '<a b="&amp;&lt;&quot;&apos;&gt;&#13;&#10;&#9;&undefined;&#xD800;"/>')
  text('entity in unquoted attribute', '<a b=&amp;/>')
  text('entity single char one', '<?xml version="1.1"?><a>&#1;&#xB;&#xC;&#x7F;&#x85;&#x2028;</a>')
  text('entity single char ten', '<a>&#1;&#xB;&#xC;&#x7F;&#x85;&#x2028;</a>')
  text('entity split by chunk', `<a>${'x'.repeat(65530)}&amp;&lt;&#x41;&undefined;</a>`)
  text('entity returns in text', '<a>&#13;&#10;</a>')
  text('entity NEL in one point one', '<?xml version="1.1"?><a>&#13;&#85;&#x2028;<![CDATA[q]]></a>')

  // --- CDATA ------------------------------------------------------------------------------
  text('cdata plain', '<a><![CDATA[x < y & z > w]]></a>')
  text('cdata brackets', '<a><![CDATA[]]]]><![CDATA[a]b]]><![CDATA[[]]></a>')
  text('cdata empty', '<a><![CDATA[]]></a>')
  text('cdata with newlines', '<a><![CDATA[a\r\nb\rc\nd]]></a>')
  text('cdata unterminated', '<a><![CDATA[unterminated')
  text('cdata before root', '<![CDATA[x]]><a/>')
  text('cdata after root', '<a/><![CDATA[x]]>')
  text('cdata split by chunk', `<a>${'y'.repeat(65530)}<![CDATA[${'z'.repeat(20)}]]></a>`)
  text('cdata marker split by chunk', `<a>${'y'.repeat(65530)}<![CDATA[zzz]]></a>`)
  text('bad cdata marker', '<a><![CDAT[x]]></a>')
  text('bad comment marker', '<a><!- x --></a>')

  // --- comments ---------------------------------------------------------------------------
  text('comment plain', '<!-- c --><a><!-- x --></a><!-- y -->')
  text('comment dashes', '<a><!-- -- --><!-- a---><!-- -----><!----><!---><!-- a -- b -- c --></a>')
  text('comment unterminated', '<a><!-- unterminated')
  text('comment before root only', '<!-- c -->')
  text('comment double dash end', '<a><!-- x ---></a>')
  text('comment split by chunk', `<a>${'y'.repeat(65530)}<!-- ${'z'.repeat(20)} --></a>`)
  text('comment marker split by chunk', `<a>${'y'.repeat(65532)}<!-- zz --></a>`)
  text('comment with entities', '<a><!-- &amp; &#13; <b> ]]></a>')

  // --- processing instructions and doctype ------------------------------------------------
  text('pi plain', '<a><?pi data?></a>')
  text('pi empty', '<a><?pi?></a>')
  text('pi before root', '<?pi x?><a/>')
  text('pi space first', '<a><? pi?></a>')
  text('pi digit first', '<a><?1 ?></a>')
  text('pi colon target', '<a><?p:i x?></a>')
  text('pi question inside', '<a><?pi a?b?c?></a>')
  text('pi unterminated', '<a><?pi unterminated')
  text('pi target xml uppercase', '<a><?XML version="1.0"?></a>')
  text('pi target xml-ish', '<a><?xmlfoo x?><a/><?Xml ?></a>')
  text('pi xml stylesheet', '<?xml version="1.0"?><?xml-stylesheet href="x"?>')
  text('doctype plain', '<!DOCTYPE a><a/>')
  text('doctype internal subset', '<!DOCTYPE a [ <!ENTITY x "y"> <!-- c --> <?pi?> ]><a>&x;</a>')
  text('doctype quoted', '<!DOCTYPE a SYSTEM "x.dtd" [<!ELEMENT a EMPTY>]><a/>')
  text('doctype no space', '<!DOCTYPEa><a/>')
  text('doctype misspelled', '<!DOCTYP><a/>')
  text('doctype after root', '<a/><!DOCTYPE a>')
  text('doctype unterminated', '<!DOCTYPE a [ ')
  text('doctype public', '<!DOCTYPE a PUBLIC "pub" "sys"><a/>')
  // `openWakaBang.length >= 7` counts UTF-16 units: an astral character counts twice.
  text('open waka bang astral seven units', '<a/><!\u{1F600}xxxx')
  text('open waka bang astral six units', '<a/><!\u{1F600}xxx')
  text('open waka bang astral before root', '<!\u{1F600}xxxxx')
  text('open waka bang astral seven units before root', '<!\u{1F600}xxxx')
  text('waka bang garbage', '<!xxxxxxxx><a/>')
  text('waka bang short garbage', '<!x?><a/>')

  // --- XML declaration -------------------------------------------------------------------
  text('decl minimal', '<?xml version="1.0"?><a/>')
  text('decl single quotes', "<?xml version='1.0' encoding='UTF-8' standalone='yes'?><a/>")
  text('decl encoding upper', '<?xml version="1.0" encoding="UTF-8"?><a/>')
  text('decl encoding utf16', '<?xml version="1.0" encoding="UTF-16"?><a/>')
  text('decl encoding latin', '<?xml version="1.0" encoding="latin1"?><a/>')
  text('decl encoding empty', '<?xml version="1.0" encoding=""?><a/>')
  text('decl encoding invalid chars', '<?xml version="1.0" encoding="utf 8"?><a/>')
  text('decl no version', '<?xml encoding="utf-8"?><a/>')
  text('decl standalone only', '<?xml standalone="yes"?><a/>')
  text('decl standalone bad', '<?xml version="1.0" standalone="maybe"?><a/>')
  text('decl standalone no encoding', '<?xml version="1.0" standalone="no"?><a/>')
  text('decl order wrong', '<?xml encoding="utf-8" version="1.0"?><a/>')
  text('decl repeated', '<?xml version="1.0" version="1.0"?><a/>')
  text('decl unknown pseudo attribute', '<?xml version="1.0" foo="bar"?><a/>')
  text('decl no space between', '<?xml version="1.0"encoding="utf-8"?><a/>')
  text('decl unquoted value', '<?xml version=1.0?><a/>')
  text('decl empty', '<?xml?><a/>')
  text('decl only question', '<?xml version="1.0"?')
  text('decl no value', '<?xml version?><a/>')
  text('decl version bad', '<?xml version="2.0"?><a/>')
  text('decl version one point one', '<?xml version="1.1"?><a>&#1;</a>')
  text('decl version one point ten', '<?xml version="1.10"?><a/>')
  text('decl version empty', '<?xml version="1."?><a/>')
  text('decl not at start', ' <?xml version="1.0"?><a/>')
  text('decl after comment', '<!-- c --><?xml version="1.0"?><a/>')
  text('decl with bom', '\uFEFF<?xml version="1.0"?><a/>')
  text('decl spaces around equals', '<?xml version = "1.0" ?><a/>')
  text('decl question inside value', '<?xml version="1.0" encoding="utf?8"?><a/>')
  text('decl newline separated', '<?xml version="1.0"\nencoding="utf-8"\nstandalone="no"\n?><a/>')
  text('decl trailing garbage', '<?xml version="1.0" encoding="utf-8" standalone="yes" extra?><a/>')
  text('decl crlf line ends', '<?xml version="1.0"?>\r\n<a/>\r\n')

  // --- byte order marks and encodings -------------------------------------------------------
  text('bom at start', '\uFEFF<a/>')
  text('bom twice', '\uFEFF\uFEFF<a/>')
  text('bom inside text', '<a>\uFEFF</a>')
  text('bom after root', '<a/>\uFEFF')
  text('bom after space', ' \uFEFF<a/>')
  text('bom split by chunk', `${' '.repeat(65535)}\uFEFF<a/>`)
  raw('utf16 le bytes', [0xff, 0xfe, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e, 0x00])
  raw('utf16 be bytes', [0xfe, 0xff, 0x00, 0x3c, 0x00, 0x61, 0x00, 0x2f, 0x00, 0x3e])
  raw('utf8 bom bytes', [0xef, 0xbb, 0xbf, 0x3c, 0x61, 0x2f, 0x3e])
  raw('utf8 bom twice bytes', [0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x3c, 0x61, 0x2f, 0x3e])
  raw('two bytes only', [0x3c, 0x3e])
  raw('empty bytes', [])
  raw('one byte', [0x20])
  text('empty text', '')
  text('space text', ' ')
  text('newline text', '\r\n')

  // --- line endings --------------------------------------------------------------------------
  text('line endings literal', '<a>\r\nb\rc\nd\te</a>')
  text('line endings in attribute', "<a b='x\r\ny' c='p\rq' d='m\nn' e='\t'/>")
  text('line endings before root', '\r\n<a/>')
  text('line endings after root', '<a/>\r\n')
  text('line endings around tags', '<a>\r\n<b/>\r\n</a>')
  text('crlf split by chunk one', `<a>${'x'.repeat(65535)}\r\ny</a>`)
  text('crlf split by chunk two', `<a>${'x'.repeat(65536)}\r\ny</a>`)
  text('crlf split by chunk zero', `<a>${'x'.repeat(65534)}\r\ny</a>`)
  text('cr at end of document', '<a>x\r')
  text('cr before tag', '<a>x\r<b/>')
  text('cr in declaration', '<?xml version="1.0"?>\r<a/>')
  text('cr in comment', '<!-- a\r\nb --><a/>')
  text('nel and ls in one point zero', '<a>\u0085\u2028</a>')
  text('nel and ls in one point one', '<?xml version="1.1"?><a>\u0085\u2028b</a>')
  text('nel in one point one attribute', '<?xml version="1.1"?><a b="x\u0085y"/>')
  text('crlf in one point one', '<?xml version="1.1"?><a>b\r\nc\r\u0085d</a>')

  // --- namespaces -------------------------------------------------------------------------
  text('ns default', '<a xmlns="u"><b xmlns=""><c/></b></a>')
  text('ns prefixed', '<p:a xmlns:p="u" p:b="v" c="w"><p:d xmlns:q="z" q:e="f"/></p:a>')
  text('ns unbound prefix on tag', '<p:a/>')
  text('ns unbound prefix on attribute', '<a p:b="v"/>')
  text('ns unbound after self closing sibling', '<r><s xmlns:p="u"/><t p:x="1"/></r>')
  text('ns bound on ancestor', '<r xmlns:p="u"><a><b p:x="1"/></a></r>')
  text('ns rebinding', '<r xmlns:p="u"><p:a xmlns:p="v"><p:b/></p:a></r>')
  text('ns undefine in one point zero', '<a xmlns:p="u"><b xmlns:p=""/></a>')
  text('ns undefine in one point one', '<?xml version="1.1"?><a xmlns:p="u"><b xmlns:p="" p:x="1" x="2"/></a>')
  text('ns empty default in one point zero', '<a xmlns=""/>')
  text('ns empty default in one point one', '<?xml version="1.1"?><a xmlns=""/>')
  text('ns xmlns prefix on tag', '<xmlns:a/>')
  text('ns xmlns prefix attribute declared', '<a xmlns:xmlns="http://www.w3.org/2000/xmlns/"/>')
  text('ns xmlns prefix bound elsewhere', '<a xmlns:xmlns="other"/>')
  text('ns xml prefix correct', '<a xmlns:xml="http://www.w3.org/XML/1998/namespace" xml:lang="en"/>')
  text('ns xml prefix wrong', '<a xmlns:xml="other" xml:lang="en"/>')
  text('ns xml prefix rebound after use', '<a xml:lang="en" xmlns:xml="other"/>')
  text('ns default to xml namespace', '<a xmlns="http://www.w3.org/XML/1998/namespace"/>')
  text('ns default to xmlns namespace', '<a xmlns="http://www.w3.org/2000/xmlns/"/>')
  text('ns xml attributes', '<a xml:lang="en" xml:space="preserve"/>')
  text('ns declaration value trimmed', '<a xmlns:p="  u  \t\n" p:b="v"/>')
  text('ns declaration value only spaces', '<a xmlns:p="   "/>')
  text('ns duplicate declaration', '<a xmlns:p="u" xmlns:p="v" p:b="1"/>')
  text('ns duplicate by eqname', '<p:a xmlns:p="u" xmlns:q="u" p:b="1" q:b="2"/>')
  text('ns duplicate by eqname after error', '<p:a xmlns:p="u" q:b="1" xmlns:q="u" p:b="2"/>')
  text('ns xmlns undeclared prefix', '<a xmlns:b="c"/>')
  text('ns whitespace in value', '<a xmlns="u\nv"/>')
  text('ns prefix case', '<A xmlns:a="u" a:B="c"/>')
  text('ns xinclude namespace', '<a xmlns:xi="http://www.w3.org/2001/XInclude"><xi:include/></a>')
  text('ns xinclude other prefix', '<a xmlns:x="http://www.w3.org/2001/XInclude"><x:include/></a>')
  text('ns xinclude attribute', '<a xmlns:xi="http://www.w3.org/2001/XInclude" xi:href="x"/>')
  text('ns xinclude declared unused', '<a xmlns:xi="http://www.w3.org/2001/XInclude"/>')
  text('ns xinclude after error', '<p:a/><b xmlns:xi="http://www.w3.org/2001/XInclude"/>')
  text('xi include without namespace', '<a><xi:include/></a>')
  text('xi include with other namespace', '<a xmlns:xi="u"><xi:include/></a>')

  // The duplicate check of prefixed attributes keys by the URI's content, and in the original
  // only reads it when the two keys have the same length.
  text('ns duplicate same length different uri', '<a xmlns:x="urn:a" xmlns:y="urn:b" x:k="1" y:k="2"/>')
  text('ns duplicate different length different uri', '<a xmlns:x="urn:a" xmlns:y="urn:bb" x:k="1" y:k="2"/>')
  text('ns duplicate same length different uri then a real one', '<a xmlns:x="urn:a" xmlns:y="urn:b" x:k="1" y:k="2" x:k="3"/>')
  text('ns duplicate same uri different local', '<a xmlns:x="urn:a" xmlns:y="urn:a" x:k="1" y:j="2"/>')
  text('ns unbound two prefixes', '<a q:k="1" r:k="2"/>')
  text('ns unbound same prefix twice', '<a q:k="1" q:k="2"/>')
  text('ns unbound prefix equals a bound uri', '<a xmlns:p="q" q:k="1" p:k="2"/>')
  text('ns unbound prefix equals a bound uri other local', '<a xmlns:p="q" q:k="1" p:j="2"/>')
  text('ns empty prefixed declaration then use', '<a xmlns:x="" x:k="1"/>')
  text('ns xml prefix attribute twice', '<a xml:a="1" xml:a="2"/>')
  text('ns xml prefix and another prefix bound to it', '<a xmlns:p="http://www.w3.org/XML/1998/namespace" xml:a="1" p:a="2"/>')
  text('ns xml prefix and another prefix bound to it other local', '<a xmlns:p="http://www.w3.org/XML/1998/namespace" xml:a="1" p:b="2"/>')
  text('ns uri with braces same', '<a xmlns:x="urn:{a}" xmlns:y="urn:{a}" x:k="1" y:k="2"/>')
  text('ns uri with braces same length different', '<a xmlns:x="urn:{a}" xmlns:y="urn:{b}" x:k="1" y:k="2"/>')
  text('ns uri with braces different length', '<a xmlns:x="urn:{a}" xmlns:y="urn:{bb}" x:k="1" y:k="2"/>')
  text('ns uri non bmp same', '<a xmlns:x="urn:\u{1F600}" xmlns:y="urn:\u{1F600}" x:k="1" y:k="2"/>')
  text('ns uri non bmp same length different', '<a xmlns:x="urn:\u{1F600}" xmlns:y="urn:\u{1F601}" x:k="1" y:k="2"/>')
  text('ns uri non bmp and bmp same units different', '<a xmlns:x="urn:\u{1F600}" xmlns:y="urn:ab" x:k="1" y:k="2"/>')
  text('ns local non bmp two prefixes', '<a xmlns:x="urn:a" xmlns:y="urn:b" x:\u{1F600}="1" y:\u{1F600}="2"/>')
  text('ns local non bmp same uri', '<a xmlns:x="urn:a" xmlns:y="urn:a" x:\u{1F600}="1" y:\u{1F600}="2"/>')
  // Resolving a prefix: the open tags from the innermost one, restored when a redeclaring tag
  // closes, and the state after an error. Each event records the URIs.
  text('ns rebinding restored after the inner tag closes', '<r xmlns:p="u"><a xmlns:p="v"><p:b/></a><p:c/></r>')
  text('ns redeclaration on a tag with an error then siblings', '<r xmlns:p="u"><a xmlns:q="v" p:x="1" p:x="2"/><p:y="1" q:z="2"/></r>')
  text('ns redeclaration closed by an outer close then siblings', '<r xmlns:p="u"><a xmlns:q="v"><b p:x="1" p:x="2"/></a><q:z="2"/><p:y="1"/></r>')
  text('ns two open tags closed at once then unbound', '<r xmlns:p="u"><a xmlns:q="v"><b/></r><q:z="1"/><p:y="2"/>')

  // --- attributes ---------------------------------------------------------------------------
  text('attr less than', '<a b="x<y" c="z"/>')
  text('attr greater than', '<a b="x>y"/>')
  text('attr mixed quotes', "<a b='x' c=\"y\" d='it\"s'/>")
  text('attr spaces around equals', '<a b = "x" c\n=\n\'y\'/>')
  text('attr no space between', '<a b="1"c="2"/>')
  text('attr without value', '<a b c="d" e/>')
  text('attr without value then space', '<a b c/>')
  text('attr unquoted', '<a b=unquoted c="d"/>')
  text('attr unquoted entity', '<a b=x&amp;y c="d"/>')
  text('attr unquoted forbidden', '<a b=]]>x/>')
  text('attr unterminated', '<a b="unterminated/>')
  text('attr equals only', '<a ="x"/>')
  text('attr name colon end', '<a b:="c"/>')
  text('attr name colon start', '<a :b="c"/>')
  text('attr name two colons', '<a b:c:d="e"/>')
  text('attr name empty', '<a =""/>')
  text('attr duplicate', '<a b="1" b="2" c="3"/>')
  text('attr duplicate case', '<a b="1" B="2"/>')
  text('attr duplicate with entity', '<a b="&lt;" b="<"/>')
  text('attr many', '<a a1="1" a2="2" a3="3" a4="4" a5="5" a6="6" a7="7" a8="8"/>')
  text('attr astral', '<a b="\uD83D\uDE00" \uD83D\uDC00="x"/>')
  text('attr tab newline cr', '<a b="x\ty\nz\rw"/>')
  text('attr character references whitespace', '<a b="&#9;&#10;&#13; x&#32;"/>')
  text('attr nbsp', '<a b="\u00A0\u2028\uFEFF"/>')
  text('attr bad chars', '<a b="\u0001\uFFFE\uFFFF"/>')
  text('attr slash then space', '<a b="x"/ >')
  text('attr slash slash', '<a b="x"//>')
  text('attr digits first', '<a 1b="x"/>')
  text('attr unicode name', '<a \u00C9\u0301="\u00E9" \u203F.\u00B7-="x"/>')
  text('attr value split by chunk', `<a b="${'v'.repeat(65530)}x" c="d"/>`)
  text('attr name split by chunk', `<a ${'b'.repeat(65530)}="x"/>`)
  text('attr value with closing bracket', '<a b="]]>"/>')
  text('attr value with question', '<a b="?"/>')
  text('attr value with bang', '<a b="!"/>')
  text('attr value with cdata text', '<a b="<![CDATA["/>')
  text('attr value ampersand at end', '<a b="&"/>')
  text('attr value entity unterminated', '<a b="&amp"/>')
  text('attr value entity split by chunk', `<a b="${'v'.repeat(65535)}&amp;x"/>`)
  text('tag name split by chunk', `<${'a'.repeat(65530)} b="c"/>`)
  text('close tag name split by chunk', `<a>${' '.repeat(65530)}</a>`)
  text('self closing split', `<a${' '.repeat(65530)}/>`)
  text('tag split inside name', `<${'a'.repeat(65540)}/>`)
  text('tag split inside close', `<a></${'a'.repeat(65530)}>`)

  // --- names -----------------------------------------------------------------------------
  text('name colon middle', '<a:b/>')
  text('name double colon', '<a::b/>')
  text('name leading colon', '<:a/>')
  text('name trailing colon', '<a:/>')
  text('name underscore', '<_a.b-c_d/>')
  text('name middle dot', '<a\u00B7b/>')
  text('name latin', '<\u00C0\u0300/>')
  text('name digit first', '<1a/>')
  text('name minus first', '<-a/>')
  text('name combining first', '<\u0300/>')
  text('name combining later', '<a\u0300/>')
  text('name ideographic space', '<a\u3000/>')
  text('name replacement char', '<\uFFFD\uFFFE/>')
  text('name private use', '<\uE000/>')
  text('name astral', '<\uD800\uDC00 \uD803\uDC00="x"/>')
  text('name astral too high', '<\uDBFF\uDFFF/>')
  text('name joiners', '<a\u200D\u200C/>')
  text('name question', '<a\u203F/>')
  text('name greek ano teleia', '<a\u0387/>')
  text('name digit zero', '<a0/>')
  text('name high range', '<\uF900\uFDCF\uFDF0\uFFFD/>')
  text('name range gaps', '<\uFDD0/><\uFDEF/><\u037E/><\u3000/>' + String.fromCodePoint(0xd7ff) + '/><\uE000/>')
  text('name space inside', '<a b/>')
  text('name tab inside', '<a\tb/>')
  text('name newline inside', '<a\nb/>')
  text('name crlf inside', '<a\r\nb/>')
  text('name uppercase', '<Ab/>')
  text('name close mismatch case', '<a></A>')
  text('name close with space', '<a></a >')
  text('name close with space inside', '<a></ a>')
  text('name close with attribute', '<a></a b>')
  text('name close empty', '<a></>')
  text('name close space only', '<a></ >')
  text('name close trailing text', '<a></a b="c">')

  // --- structure ----------------------------------------------------------------------------
  text('two roots', '<a/><b/>')
  text('text before root', 'x<a/>')
  text('space before root', '  <a/>')
  text('space after root', '<a/>  ')
  text('text after root', '<a/>x')
  text('text after root once', '<a/>x<b/>y')
  text('cdata after root error once', '<a/>]]><![CDATA[x]]>')
  text('nested mismatch', '<a><b></a>')
  text('nested mismatch deep', '<a><b><c></b></a>')
  text('close unmatched', '</a>')
  text('close unmatched with text', '<a></a></b>')
  text('close root twice', '<a></a></a>')
  text('unclosed', '<a>')
  text('unclosed nested', '<a><b>')
  text('empty element', '<a/>')
  text('empty element space', '<a />')
  text('empty element slash space', '<a/ >')
  text('empty element slash slash', '<a//>')
  text('empty element after name space slash', '<a /><b/>')
  text('forbidden sequence', '<a>]]></a>')
  text('forbidden sequence split', `<a>${'x'.repeat(65530)}]]></a>`)
  text('forbidden sequence split two', `<a>${'x'.repeat(65531)}]]></a>`)
  text('forbidden sequence split three', `<a>${'x'.repeat(65532)}]]></a>`)
  text('brackets legal', '<a>]] ]]> ]] ]]></a>')
  text('brackets across tags', '<a>]]<b/>]></a>')
  text('text with ampersand runs', '<a>x&amp;y&lt;z&gt;w</a>')
  text('text split by chunk', `<a>${'t'.repeat(65535)}u</a>`)
  text('text split by chunk at surrogate', `<a>${'t'.repeat(65535)}\uD83D\uDE00u</a>`)
  text('text split by chunk inside surrogate', `<a>${'t'.repeat(65535)}x\uD83D\uDE00u</a>`)
  text('text split by chunk inside surrogate two', `<a>${'t'.repeat(65534)}x\uD83D\uDE00u</a>`)
  text('text split by chunk before tag', `<a>${'t'.repeat(65535)}<b/>u</a>`)
  text('text split by chunk before close', `<a>${'t'.repeat(65535)}</a>`)
  text('text split by chunk before entity', `<a>${'t'.repeat(65535)}&amp;u</a>`)
  text('text split by chunk before newline', `<a>${'t'.repeat(65535)}\nu</a>`)
  text('depth 64', `${'<a>'.repeat(64)}${'</a>'.repeat(64)}`)
  text('depth 65', `${'<a>'.repeat(65)}${'</a>'.repeat(65)}`)
  text('depth 64 self closing', '<a>'.repeat(63) + '<a/>' + '</a>'.repeat(63))
  text('depth 65 self closing', '<a>'.repeat(64) + '<a/>' + '</a>'.repeat(64))
  text('elements 100000', `<r>${'<a/>'.repeat(99998)}</r>`)
  text('elements 100001', `<r>${'<a/>'.repeat(99999)}</r>`)
  text('elements 100000 after error', `<r x>${'<a/>'.repeat(99998)}</r>`)
  text('elements 100001 after error', `<r x>${'<a/>'.repeat(99999)}</r>`)
  text('xml space preserve', '<a xml:space="preserve">  x  <b xml:space="default"/>  y</a>')
  text('whitespace only text', '<a>  \t\n </a>')
  text('whitespace between children', '<a>\n  <b/>\n  <c/>\n</a>')
  text('weird tag start', '<!x><a/>')
  text('weird tag start two', '<!><a/>')
  text('weird tag start three', '<!-><a/>')
  text('weird tag start four', '<![><a/>')
  text('weird tag start five', '<![CDATA><a/>')
  text('weird tag start six', '<![CDATA[x><a/>')
  text('weird tag start seven', '<!DOCTYPE><a/>')
  text('weird tag start eight', '<!DOCTYPE [><a/>')
  text('weird tag start nine', '<!- -<a/>')
  text('question only', '<?><a/>')
  text('question and space', '<? ?><a/>')
  text('slash only', '</><a/>')
  text('slash space', '</ ><a/>')
  text('less than only', '<')
  text('less than end', '<a')
  text('less than a end', '<a/')
  text('less than a space end', '<a ')
  text('less than a b end', '<a b')
  text('less than a b equals end', '<a b=')
  text('less than a b quote end', '<a b="')
  text('less than a b quote x end', '<a b="x')
  text('less than a b quote x close end', '<a b="x"')
  text('less than a b quote x close slash end', '<a b="x"/')
  text('less than close a', '</a')
  text('less than close a space', '</a ')
  text('less than bang', '<!')
  text('less than bang dash', '<!-')
  text('less than bang dash dash', '<!--')
  text('less than bang dash dash x', '<!-- x')
  text('less than bang dash dash x dash', '<!-- x -')
  text('less than bang bracket', '<![')
  text('less than bang bracket c', '<![C')
  text('less than bang bracket cdata', '<![CDATA[')
  text('less than bang bracket cdata x', '<![CDATA[x')
  text('less than bang bracket cdata x bracket', '<![CDATA[x]')
  text('less than bang bracket cdata x bracket bracket', '<![CDATA[x]]')
  text('less than question xml', '<?xml')
  text('less than question xml space', '<?xml ')
  text('less than question xml space version', '<?xml version')
  text('less than question xml space version equals', '<?xml version=')
  text('less than question xml space version equals quote', '<?xml version="')
  text('less than question xml space version equals quote one', '<?xml version="1')
  text('less than question xml space version equals quote one point', '<?xml version="1.')
  text('less than question xml space version equals quote one point zero', '<?xml version="1.0')
  text('less than question xml space version equals quote one point zero quote', '<?xml version="1.0"')
  text('less than question xml space version equals quote one point zero quote space', '<?xml version="1.0" ')
  text('less than question xml space version equals quote one point zero quote question', '<?xml version="1.0"?')
  text('less than question xml space version equals quote one point zero quote question trailing', '<?xml version="1.0"?>')
  text('truncated at every length', '<?xml version="1.0" encoding="utf-8"?><!DOCTYPE a [<!ENTITY x "y">]><!-- c --><r a="b" xmlns:p="u"><p:c/></r>')
  text('nul byte', '<a>\u0000</a>')
  text('control chars in text', '<a>\u0001\u0008\u000B\u000C\u001F\u007F\u009F</a>')
  text('control chars in one point one', '<?xml version="1.1"?><a>\u0001\u0008\u000B\u000C\u001F\u007F\u009F</a>')
  text('lone high surrogate in text', '<a>\uD800</a>')
  text('lone low surrogate in text', '<a>\uDC00</a>')
  text('surrogates in name', '<\uD800/>')
  text('surrogates in attribute', '<a b="\uD800"/>')
  raw('invalid utf8 continuation', new Uint8Array([...bytes('<a>'), 0xc3, ...bytes('</a>')]))
  raw('invalid utf8 lone continuation', new Uint8Array([...bytes('<a>x'), 0xa9, ...bytes('</a>')]))
  raw('invalid utf8 overlong', [0x3c, 0x61, 0x3e, 0xc0, 0x80, 0x3c, 0x2f, 0x61, 0x3e])
  raw('invalid utf8 surrogate', [0x3c, 0x61, 0x3e, 0xed, 0xa0, 0x80, 0x3c, 0x2f, 0x61, 0x3e])
  raw('invalid utf8 too high', [0x3c, 0x61, 0x3e, 0xf4, 0x90, 0x80, 0x80, 0x3c, 0x2f, 0x61, 0x3e])
  raw('invalid utf8 truncated', [0x3c, 0x61, 0x3e, 0xf0, 0x9f, 0x98])
  raw('invalid utf8 fe byte', [0x3c, 0x61, 0x3e, 0xfe, 0x3c, 0x2f, 0x61, 0x3e])
  raw('invalid utf8 ff byte', [0x3c, 0x61, 0x3e, 0xff, 0x3c, 0x2f, 0x61, 0x3e])
  raw('invalid utf8 after bom', [0xef, 0xbb, 0xbf, 0xff, 0x3c, 0x61, 0x2f, 0x3e])
  raw('valid utf8 multibyte', bytes('<a>\u00E9\u20AC\uD83D\uDE00\u00A0</a>'))
  raw('valid utf8 in name', bytes('<\u00E9 \u00E9="\u00E9"/>'))
  raw('valid utf8 four byte in name', bytes('<\uD800\uDC00/>'))
  raw('bytes with nul', bytes('<a>\u0000</a>'))
  raw('bytes with crlf', bytes('<a>\r\n</a>'))
  raw('bytes just under limit', bytes('<a>' + 'x'.repeat(4 * 1024 * 1024 - 7) + '</a>'))
  raw('bytes over entry limit', bytes('<a>' + 'x'.repeat(4 * 1024 * 1024 - 6) + '</a>'))
  raw('bytes over input limit', bytes('<a>' + 'x'.repeat(8 * 1024 * 1024) + '</a>'))
  text('text at entry limit', '<a>' + 'x'.repeat(4 * 1024 * 1024 - 7) + '</a>')
  text('text over entry limit', '<a>' + 'x'.repeat(4 * 1024 * 1024 - 6) + '</a>')
  text('text astral at entry limit', '<a>' + '\uD83D\uDE00'.repeat(1048573) + 'xxxxx' + '</a>')
  text('text astral over entry limit', '<a>' + '\uD83D\uDE00'.repeat(1048573) + 'xxxxxx' + '</a>')
  text('text two byte chars at entry limit', '<a>' + '\u00E9'.repeat(2097148) + 'x' + '</a>')
  text('text two byte chars over entry limit', '<a>' + '\u00E9'.repeat(2097148) + 'xy' + '</a>')
  text('text split into many chunks', '<a>' + 'x'.repeat(200000) + '</a>')
  text('text split into many chunks with tags', '<a>' + '<b/>'.repeat(50000) + '</a>')
  text('text split into many chunks with entities', '<a>' + '&amp;'.repeat(30000) + '</a>')
  text('text split into many chunks with newlines', '<a>' + 'a\r\nb'.repeat(30000) + '</a>')
  text('text split into many chunks with cdata', '<a>' + '<![CDATA[x]]>'.repeat(20000) + '</a>')
  text('text split into many chunks with comments', '<a>' + '<!-- x -->'.repeat(20000) + '</a>')
  text('attr astral', '<a b="' + '\uD83D\uDE00'.repeat(10) + '"/>')
  text('attr astral split by chunk', `<a b="${'\uD83D\uDE00'.repeat(32767)}x"/>`)
  text('attr astral split inside', `<a b="${'\uD83D\uDE00'.repeat(32767)}x"/>`)
  return list
}
// A recording handler set: every event, snapshotted as it is reported.
function recorder() {
  const events = []
  const tag = (t) => [
    'tag',
    t.name,
    t.prefix,
    t.local,
    t.uri,
    t.isSelfClosing,
    Object.values(t.attributes).map((a) => [a.name, a.prefix, a.local, a.value, a.uri]),
    Object.entries(t.ns)
  ]
  return {
    events,
    handlers: {
      xmldecl: (d) => events.push(['xmldecl', d.version, d.encoding, d.standalone]),
      text: (v) => events.push(['text', v]),
      cdata: (v) => events.push(['cdata', v]),
      comment: (v) => events.push(['comment', v]),
      opentagstart: (t) => events.push(['opentagstart', t.name]),
      attribute: (a) => events.push(['attribute', a.name, a.prefix, a.local, a.value, a.uri]),
      opentag: (t) => events.push(tag(t)),
      closetag: (t) => events.push(tag(t)),
      end: () => events.push(['end'])
    }
  }
}

// Long runs are stored as a unit and a count, to keep the data file small. A compressed value
// is `{ parts: [...] }`; each part is a plain value or `{ unit, count }`. Strings are compressed
// by code point, byte inputs as base64 of their literal and repeated parts.
function runLength(items, key, joinLiteral, minRun) {
  const keys = items.map(key)
  const parts = []
  let literal = []
  const flush = () => {
    if (!literal.length) return
    if (joinLiteral) parts.push(literal.join(''))
    else for (const item of literal) parts.push(item)
    literal = []
  }
  let i = 0
  while (i < items.length) {
    let best = null
    // Only strings repeat by a pattern of several items; arrays repeat by single items.
    const maxPeriod = joinLiteral ? 256 : 1
    for (let period = 1; period <= maxPeriod && i + period < items.length; period++) {
      let run = period
      while (i + run < items.length && keys[i + run] === keys[i + run - period]) run++
      if (run >= Math.max(minRun, 3 * period) && (!best || run > best.run)) best = { period, run }
    }
    if (!best) {
      literal.push(items[i])
      i++
      continue
    }
    const count = Math.floor(best.run / best.period)
    flush()
    parts.push({ unit: joinLiteral ? items.slice(i, i + best.period).join('') : items[i], count })
    i += count * best.period
  }
  flush()
  // Only a string may come back as itself; an array of one part stays an array.
  if (!joinLiteral) return { parts }
  return parts.length === 1 && typeof parts[0] === 'string' ? parts[0] : { parts }
}

function compressString(value) {
  if (typeof value !== 'string' || value.length < 256) return value
  const compressed = runLength(Array.from(value), (c) => c, true, 64)
  return typeof compressed === 'object' && 'parts' in compressed ? { sparts: compressed.parts } : compressed
}

// The event list is compressed as JSON text: the string compressor handles the repeated
// event patterns of large documents.
function compressEvents(events) {
  return compressString(JSON.stringify(events))
}

function encodeBytes(input) {
  const bytes = Array.from(input)
  if (bytes.length < 256) return Buffer.from(input).toString('base64')
  const compressed = runLength(bytes, (b) => b, false, 64)
  if (typeof compressed !== 'object') return Buffer.from([compressed]).toString('base64')
  const b64 = (array) => Buffer.from(array).toString('base64')
  const parts = []
  let literal = []
  for (const part of compressed.parts) {
    if (typeof part === 'number') {
      literal.push(part)
      continue
    }
    if (literal.length) parts.push(b64(literal))
    literal = []
    parts.push({ unit: b64([part.unit]), count: part.count })
  }
  if (literal.length) parts.push(b64(literal))
  return parts.length === 1 && typeof parts[0] === 'string' ? parts[0] : { parts }
}

function encodeInput(input) {
  if (typeof input === 'string') return { text: compressString(input) }
  return { bytes: encodeBytes(input) }
}

const results = []
for (const { name, input } of cases()) {
  const { events, handlers } = recorder()
  let outcome
  let summary = null
  try {
    summary = parseBoundedXml(input, handlers)
    outcome = 'ok'
  } catch (error) {
    outcome = error.code ?? String(error)
  }
  results.push({ name, input: encodeInput(input), outcome, summary, events: compressEvents(events) })
}
// Written in ASCII: the names and texts mix scripts on purpose, which the repository's check for
// broken encodings would take for damaged text.
const escaped = (unit) => `${String.fromCharCode(92)}u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`
writeFileSync(
  new URL('../tests/data/xml-reference.json', import.meta.url),
  JSON.stringify(results).replace(/[^ -~]/g, escaped)
)
console.log('wrote', results.length, 'cases')
