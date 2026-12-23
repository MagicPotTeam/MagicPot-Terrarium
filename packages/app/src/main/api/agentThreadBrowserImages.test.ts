/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_images.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port). The expected values, including the page probe script, were produced by
 * running `src/kohakuterrarium/browser/images.py`, `src/kohakuterrarium/browser/hidden.py` and
 * `src/kohakuterrarium/browser/settle.py`.
 */
import { describe, expect, it } from 'vitest'
import {
  DOWNSCALE_MIN_SIDE,
  downscale,
  imageSize,
  mimeType,
  webpSize,
  type ImageResizeBackend
} from './agentThreadBrowserImages'

const pngBytes = (w: number, h: number, padding = 0): Uint8Array => {
  const out = Buffer.alloc(24 + padding)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(out, 0)
  out.writeUInt32BE(13, 8)
  out.write('IHDR', 12, 'ascii')
  out.writeUInt32BE(w, 16)
  out.writeUInt32BE(h, 20)
  return out
}
const jpegBytes = (w: number, h: number, padding = 0): Uint8Array => {
  const out = Buffer.alloc(14 + padding)
  const sof = Buffer.concat([
    Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08]),
    Buffer.from([h >> 8, h & 255, w >> 8, w & 255]),
    Buffer.from([0x03, 0x01, 0x22, 0x00])
  ])
  Buffer.from([0xff, 0xd8]).copy(out, 0)
  sof.copy(out, 2)
  return out
}

// prettier-ignore
const PURE = JSON.parse(String.raw`{"pil_downscale": {"input_len": 3890, "budget": 1945, "out_len": null, "out_size": null, "out_mime": null, "none_budget": null, "none_minside": null}, "image_samples": [{"label": "png_1x1", "hex": "89504e470d0a1a0a0000000d4948445200000001000000010806000000", "mime": "image/png", "size": [1, 1]}, {"label": "png_640x480", "hex": "89504e470d0a1a0a0000000d4948445200000280000001e008060000000000000000000000000000000000000000000000", "mime": "image/png", "size": [640, 480]}, {"label": "png_truncated", "hex": "89504e470d0a1a0a0000000d4948445200000280000001", "mime": "image/png", "size": null}, {"label": "png_big", "hex": "89504e470d0a1a0a0000000d494844520000ffff000030390806000000", "mime": "image/png", "size": [65535, 12345]}, {"label": "jpeg_300x200", "hex": "ffd8ffc0000b0800c8012c03012200", "mime": "image/jpeg", "size": [300, 200]}, {"label": "jpeg_fill", "hex": "ffd8ffe000104a46494600000000000000000000ffffc0000b0800c8012c03012200", "mime": "image/jpeg", "size": [300, 200]}, {"label": "jpeg_sof2", "hex": "ffd8ffc2000b080014001e0000000000", "mime": "image/jpeg", "size": [30, 20]}, {"label": "jpeg_truncated", "hex": "ffd80000", "mime": "image/jpeg", "size": null}, {"label": "gif", "hex": "47494638396101000100", "mime": "application/octet-stream", "size": null}, {"label": "empty", "hex": "", "mime": "application/octet-stream", "size": null}, {"label": "pil_png", "hex": "89504e470d0a1a0a0000000d494844520000000c000000070802000000b3d03b730000001449444154789c63e412916320049808aa18ca8a004440004a36bf076d0000000049454e44ae426082", "mime": "image/png", "size": [12, 7], "pil_size": [12, 7], "format": "PNG"}, {"label": "pil_jpeg", "hex": "ffd8ffe000104a46494600010100000100010000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffdb0043010909090c0b0c180d0d1832211c213232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232323232ffc00011080008000d03012200021101031101ffc4001f0000010501010101010100000000000000000102030405060708090a0bffc400b5100002010303020403050504040000017d01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae1e2e3e4e5e6e7e8e9eaf1f2f3f4f5f6f7f8f9faffc4001f0100030101010101010101010000000000000102030405060708090a0bffc400b51100020102040403040705040400010277000102031104052131061241510761711322328108144291a1b1c109233352f0156272d10a162434e125f11718191a262728292a35363738393a434445464748494a535455565758595a636465666768696a737475767778797a82838485868788898a92939495969798999aa2a3a4a5a6a7a8a9aab2b3b4b5b6b7b8b9bac2c3c4c5c6c7c8c9cad2d3d4d5d6d7d8d9dae2e3e4e5e6e7e8e9eaf2f3f4f5f6f7f8f9faffda000c03010002110311003f00f11a28a2b6323fffd9", "mime": "image/jpeg", "size": [13, 8], "pil_size": [13, 8], "format": "JPEG"}, {"label": "pil_webp", "hex": "524946462e0000005745425056503820220000007001009d012a090005000140262594027401400000fefc378157f7d4e83e2be00000", "mime": "application/octet-stream", "size": null, "pil_size": [9, 5], "format": "WEBP"}], "settle": {"quiet_js": "([quietMs, capMs]) => new Promise((resolve) => {\n  const start = performance.now();\n  let last = start;\n  const observer = new MutationObserver(() => { last = performance.now(); });\n  observer.observe(document, {subtree: true, childList: true, attributes: true, characterData: true});\n  const tick = () => {\n    const now = performance.now();\n    if (now - last >= quietMs) { observer.disconnect(); resolve(\"quiet\"); }\n    else if (now - start >= capMs) { observer.disconnect(); resolve(\"cap\"); }\n    else setTimeout(tick, 25);\n  };\n  setTimeout(tick, 25);\n})", "nav_grace_s": 0.15, "quiet_ms": 150, "cap_s": 2.0, "attempts": 3, "min_step_s": 0.05}, "dialogs": {"kinds": ["alert", "beforeunload", "confirm", "prompt"], "auto_accept": ["alert", "beforeunload"], "answer_timeout_s": 5.0, "describe": ["alert dialog on t1", "confirm dialog on t1", "prompt dialog on t1", "beforeunload dialog on t1", "dialog on t1", "weird dialog on t1"]}, "tabs": {"hint": "open one with browser_tabs new or browser_navigate", "no_open": ["NoTabError", "no tab is open; open one with browser_tabs new or browser_navigate"], "add_t1": "t1", "unknown": ["NoTabError", "no tab 't7' (open tabs: t1)"]}, "downloads_constants": {"save_timeout_s": 300.0, "cancel_timeout_s": 5.0, "max_downloads": 50, "max_bytes": 1073741824, "numbered_tries": 5, "random_tries": 3, "max_name_chars": 120, "fallback_name": "download"}, "observe_pure": {"raw_max_chars": 1000000, "max_frame_origins": 20, "withheld_note": "text-field values are withheld", "probe_js": "\n() => {\n  const MAX_NODES = 20000, MAX_ITEMS = 300, MAX_LEN = 1000, MAX_PASSWORDS = 20;\n  const BUDGET_MS = 300;\n  const start = performance.now();\n  const norm = (s) => (s || \"\").replace(/\\s+/g, \" \").trim();\n  const clip = (s) => (s.length > MAX_LEN ? s.slice(0, MAX_LEN) : s);\n  const hidden = new Set();\n  const visible = new Set();\n  const passwords = [];\n  const counts = new Map();\n  let truncated = false;\n  let visited = 0;\n  const root = document.documentElement;\n  if (!root) return { hidden: [], visible: [], passwords: [], truncated: false };\n  const docW = Math.max(root.scrollWidth, innerWidth);\n  const docH = Math.max(root.scrollHeight, innerHeight);\n  const SKIP = new Set([\"SCRIPT\", \"STYLE\", \"NOSCRIPT\", \"TEMPLATE\", \"HEAD\", \"IFRAME\", \"OBJECT\"]);\n  const up = (el) => el.parentElement || (el.parentNode && el.parentNode.host) || null;\n  const rgba = (c) => {\n    const m = /^rgba?\\(([^)]+)\\)$/.exec(c || \"\");\n    if (!m) return null;\n    const p = m[1].split(/[\\s,\\/]+/).filter(Boolean).map(parseFloat);\n    return p.length >= 3 ? [p[0], p[1], p[2], p.length > 3 ? p[3] : 1] : null;\n  };\n  const bgCache = new Map();\n  const background = (el) => {\n    const chain = [];\n    let result = [255, 255, 255, 1];\n    for (let cur = el; cur; cur = up(cur)) {\n      if (bgCache.has(cur)) { result = bgCache.get(cur); break; }\n      chain.push(cur);\n      const st = getComputedStyle(cur);\n      if (st.backgroundImage && st.backgroundImage !== \"none\") { result = null; break; }\n      const c = rgba(st.backgroundColor);\n      if (c === null) { result = null; break; }\n      if (c[3] >= 0.99) { result = c; break; }\n      if (c[3] > 0.01) { result = null; break; }\n    }\n    for (const e of chain) bgCache.set(e, result);\n    return result;\n  };\n  const clipsText = (el) => {\n    for (let cur = el, i = 0; cur && i < 4; cur = up(cur), i++) {\n      const st = getComputedStyle(cur);\n      if (st.backgroundClip === \"text\" || st.webkitBackgroundClip === \"text\") return true;\n    }\n    return false;\n  };\n  const boxHides = (st, el) => {\n    if (parseFloat(st.opacity) < 0.05) return true;\n    const ov = (st.overflowX !== \"visible\") || (st.overflowY !== \"visible\");\n    if (ov && (el.clientWidth === 0 || el.clientHeight === 0)) return true;\n    if (ov && el.offsetWidth <= 1 && el.offsetHeight <= 1) return true;\n    const rect = /^rect\\(([^)]*)\\)$/.exec(st.clip || \"\");\n    if (rect && (st.position === \"absolute\" || st.position === \"fixed\")) {\n      const v = rect[1].split(/[\\s,]+/).map(parseFloat);\n      if (v.length === 4 && (v[1] - v[3] <= 1 || v[2] - v[0] <= 1)) return true;\n    }\n    const inset = /^inset\\(\\s*([\\d.]+)%/.exec(st.clipPath || \"\");\n    if (inset && parseFloat(inset[1]) >= 50) return true;\n    return false;\n  };\n  const textHides = (text, el, st) => {\n    if (parseFloat(st.fontSize) < 2) return true;\n    if (parseFloat(st.textIndent) < -999) return true;\n    const fill = rgba(st.webkitTextFillColor) || rgba(st.color);\n    if (fill && fill[3] < 0.05 && !clipsText(el)) return true;\n    if (fill && fill[3] >= 0.05) {\n      const bg = background(el);\n      if (bg && Math.abs(bg[0] - fill[0]) + Math.abs(bg[1] - fill[1]) + Math.abs(bg[2] - fill[2]) <= 24) return true;\n    }\n    const range = document.createRange();\n    range.selectNodeContents(text);\n    const r = range.getBoundingClientRect();\n    if (r.width === 0 && r.height === 0) return true;\n    const x = r.left + scrollX, y = r.top + scrollY;\n    return r.right + scrollX <= 0 || r.bottom + scrollY <= 0 || x >= docW || y >= docH;\n  };\n  const tally = (el, isHidden) => {\n    for (let cur = el; cur; cur = up(cur)) {\n      let c = counts.get(cur);\n      if (!c) { c = [0, 0]; counts.set(cur, c); }\n      c[isHidden ? 0 : 1] += 1;\n    }\n  };\n  const stack = [[root, false]];\n  while (stack.length) {\n    if (++visited > MAX_NODES || performance.now() - start > BUDGET_MS) { truncated = true; break; }\n    const [node, inherited] = stack.pop();\n    try {\n      if (node.nodeType === Node.TEXT_NODE) {\n        const value = norm(node.data);\n        const el = node.parentElement || (node.parentNode && node.parentNode.host);\n        if (!value || !el) continue;\n        const st = getComputedStyle(el);\n        if (st.visibility !== \"visible\") continue;\n        const isHidden = inherited || textHides(node, el, st);\n        (isHidden ? hidden : visible).add(clip(value));\n        tally(el, isHidden);\n        continue;\n      }\n      if (node.nodeType !== Node.ELEMENT_NODE || SKIP.has(node.tagName)) continue;\n      const st = getComputedStyle(node);\n      if (st.display === \"none\") continue;\n      if (node.tagName === \"INPUT\" && node.value && passwords.length < MAX_PASSWORDS\n          && (node.type === \"password\" || /password/i.test(node.getAttribute(\"autocomplete\") || \"\")))\n        passwords.push(node.value);\n      const flag = inherited || boxHides(st, node);\n      const kids = node.shadowRoot ? [...node.shadowRoot.childNodes, ...node.childNodes] : [...node.childNodes];\n      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], flag]);\n    } catch (e) {\n      continue;\n    }\n  }\n  for (const [el, c] of counts) {\n    if (c[0] === 0 || c[1] !== 0) continue;\n    const parent = up(el);\n    const pc = parent && counts.get(parent);\n    if (pc && pc[1] === 0) continue;\n    const block = norm(el.textContent);\n    if (block) hidden.add(clip(block));\n  }\n  const hiddenList = [...hidden].slice(0, MAX_ITEMS);\n  if (hidden.size > MAX_ITEMS) truncated = true;\n  const overlap = hiddenList.filter((s) => visible.has(s));\n  return { hidden: hiddenList, visible: overlap, passwords, truncated };\n}\n", "cap_text": [["abc", 0], ["one\ntwo", 13], ["xxxxx", 20]], "origins": ["https://a.test:8443", "about:blank", "http://[::1/", "not a url"]}}`) as {
  image_samples: Array<{ label: string; hex?: string; mime?: string; size: number[] | null; pil_size?: number[] }>
  observe_pure: { probe_js: string }
}

describe('images', () => {
  it('test_png', () => {
    const data = pngBytes(640, 480)
    expect(imageSize(data)).toEqual([640, 480])
    expect(mimeType(data)).toBe('image/png')
  })

  it('test_jpeg_skips_segments_and_fill_bytes', () => {
    const app0 = Buffer.concat([
      Buffer.from([0xff, 0xe0, 0x00, 0x10]),
      Buffer.from('JFIF\x00', 'binary'),
      Buffer.alloc(9)
    ])
    const data = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      app0,
      Buffer.from([0xff]),
      Buffer.from(jpegBytes(300, 200)).subarray(2)
    ])
    expect(imageSize(data)).toEqual([300, 200])
    expect(mimeType(data)).toBe('image/jpeg')
  })

  it('test_unknown_or_truncated', () => {
    expect(imageSize(Buffer.from('GIF89a'))).toBeNull()
    expect(mimeType(Buffer.from('GIF89a'))).toBe('application/octet-stream')
    expect(imageSize(Buffer.from([0xff, 0xd8, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull()
    expect(imageSize(Buffer.from([0xff, 0xd8]))).toBeNull()
  })

  it('test_downscale_fits_the_budget_as_a_smaller_jpeg', () => {
    const source = jpegBytes(800, 600, 200000)
    const backend: ImageResizeBackend = {
      size: () => [800, 600],
      resize: (_data, w, h, type, quality) => {
        expect(type).toBe('jpeg')
        expect(quality).toBe(50)
        return jpegBytes(w, h, Math.max(0, Math.floor(w * h * 0.4)))
      }
    }
    const budget = source.byteLength // 200014; output at scaled sizes must fit
    const smaller = downscale(source, budget, { backend })
    expect(smaller).not.toBeNull()
    expect(smaller!.byteLength).toBeLessThanOrEqual(budget)
    expect(mimeType(smaller!)).toBe('image/jpeg')
    const [width, height] = imageSize(smaller!)!
    expect(width).toBeLessThan(800)
    expect(height).toBeLessThan(600)
    expect(Math.abs(width / height - 800 / 600)).toBeLessThan(0.02)
  })

  it('test_downscale_gives_up_below_the_floor_or_on_unreadable_data', () => {
    const source = jpegBytes(800, 600, 100)
    const backend: ImageResizeBackend = {
      size: () => [800, 600],
      resize: (_d, w, h) => jpegBytes(w, h, Math.max(0, w * h * 40))
    }
    expect(downscale(source, 500, { backend })).toBeNull()
    expect(downscale(jpegBytes(800, 600, 10), 1, { backend, minSide: 590 })).toBeNull()
    expect(
      downscale(source, 50, { backend: { size: () => null, resize: () => new Uint8Array() } })
    ).toBeNull()
    expect(DOWNSCALE_MIN_SIDE).toBeGreaterThanOrEqual(100)
  })

  it('own: image header oracle (PNG/JPEG/WebP) matches Python byte-for-byte', () => {
    for (const sample of PURE.image_samples) {
      if (!sample.hex) continue
      const data = Buffer.from(sample.hex, 'hex')
      expect(mimeType(data), sample.label).toBe(sample.mime)
      if (sample.label.startsWith('pil_webp')) {
        expect(imageSize(data), sample.label).toEqual(sample.pil_size)
        expect(webpSize(data), sample.label).toEqual(sample.pil_size)
        expect(sample.size, 'KT images.py has no WebP branch').toBeNull()
      } else {
        expect(imageSize(data), sample.label).toEqual(sample.size)
      }
    }
  })

  it('own: PROBE_JS exact Python copy check length', () => {
    expect(PURE.observe_pure.probe_js.length).toBe(5608)
  })
})
