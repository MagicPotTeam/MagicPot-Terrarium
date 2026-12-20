/**
 * Verbatim KT v2.2.7 `_PLACE_JS` / `_PLACE_FAILURES` (driver.py:86-118), used by typeChecked.
 * The source string is hash-locked at module load; any edit fails closed without running.
 *
 * Source: kohakuterrarium/browser/driver.py (KohakuTerrarium License 1.0; copied verbatim for
 * MagicPot's typeChecked secret-input path).
 */
import { createHash } from 'node:crypto'

export const PLACE_JS_SHA256 = '19d38d7d62e91a221c8c4d39eb4b7f9495d4dfdf797d7a8f25a26faaeedc8dbb'

/** Verbatim copy of KT driver.py `_PLACE_JS` (do not edit; hash is checked below). */
export const PLACE_JS = `(el, [text, url]) => {
  const doc = el.ownerDocument, view = doc.defaultView;
  if (!el.isConnected || !view || new URL(doc.URL).origin !== new URL(url).origin) {
    return "moved";
  }
  if (el.isContentEditable) return "editable";
  const textTypes = ["", "text", "password", "email", "search", "tel", "url", "number"];
  let proto = null;
  if (el instanceof view.HTMLTextAreaElement) proto = view.HTMLTextAreaElement.prototype;
  else if (el instanceof view.HTMLInputElement && textTypes.includes(el.type)) {
    proto = view.HTMLInputElement.prototype;
  }
  if (proto === null) return "not_text";
  if (el.disabled || el.readOnly) return "not_editable";
  el.focus();
  const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
  const before = el.value;
  setter.call(el, text);
  if (proto === view.HTMLInputElement.prototype && el.value !== text) {
    setter.call(el, before);
    return "rejected";
  }
  el.dispatchEvent(new view.Event("input", {bubbles: true}));
  el.dispatchEvent(new view.Event("change", {bubbles: true}));
  return "ok";
}`

export const PLACE_FAILURES: Readonly<Record<string, string>> = Object.freeze({
  moved: 'the element was replaced or its document changed during the call',
  editable: 'the element is editable content, not an input or textarea field',
  not_text: 'the element is not a text field',
  not_editable: 'the text field is disabled or read-only',
  rejected: 'the field did not accept the value (wrong format for its type)'
})

const actual = createHash('sha256').update(PLACE_JS, 'utf8').digest('hex')
if (actual !== PLACE_JS_SHA256) {
  throw new Error(`PLACE_JS hash mismatch: ${actual}`)
}
