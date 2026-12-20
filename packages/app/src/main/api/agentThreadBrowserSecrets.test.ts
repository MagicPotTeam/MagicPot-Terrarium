/**
 * Ported from KohakuTerrarium v2.2.7 `tests/unit/browser/test_secrets.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port: vitest; `env` fixture sets/deletes `process.env` and restores it; tuple
 * assertions use arrays; `"name" in store` is `store.has(name)`; `pytest.raises` is
 * `expect(...).toThrow`).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConfigError, NotFoundError } from './agentThreadBrowserErrors'
import {
  MIN_REDACT_LENGTH,
  parseOrigin,
  pyIntStatus,
  pyIsDigitString,
  pyRepr,
  SecretStore,
  valueForms,
  webOrigin
} from './agentThreadBrowserSecrets'

type DigitOracle = {
  python: string
  unicode: string
  isdigitRanges: number[][]
  intSingleRanges: number[][]
  whitespaceRanges: number[][]
  isdigitCount: number
  intSingleCount: number
  suffix7: { isdigitCount: number; intCount: number; intSum: number; intXor: number }
  prefix7: { isdigitCount: number; intCount: number; intSum: number; intXor: number }
  pairs: {
    alphabetSize: number
    isdigitCount: number
    intCount: number
    valueCount: number
    valueSum: number
    hash: number
  }
}

// prettier-ignore
const DIGIT_ORACLE = {"python": "3.13.12", "unicode": "15.1.0", "isdigitRanges": [[48, 57], [178, 179], [185, 185], [1632, 1641], [1776, 1785], [1984, 1993], [2406, 2415], [2534, 2543], [2662, 2671], [2790, 2799], [2918, 2927], [3046, 3055], [3174, 3183], [3302, 3311], [3430, 3439], [3558, 3567], [3664, 3673], [3792, 3801], [3872, 3881], [4160, 4169], [4240, 4249], [4969, 4977], [6112, 6121], [6160, 6169], [6470, 6479], [6608, 6618], [6784, 6793], [6800, 6809], [6992, 7001], [7088, 7097], [7232, 7241], [7248, 7257], [8304, 8304], [8308, 8313], [8320, 8329], [9312, 9320], [9332, 9340], [9352, 9360], [9450, 9450], [9461, 9469], [9471, 9471], [10102, 10110], [10112, 10120], [10122, 10130], [42528, 42537], [43216, 43225], [43264, 43273], [43472, 43481], [43504, 43513], [43600, 43609], [44016, 44025], [65296, 65305], [66720, 66729], [68160, 68163], [68912, 68921], [69216, 69224], [69714, 69722], [69734, 69743], [69872, 69881], [69942, 69951], [70096, 70105], [70384, 70393], [70736, 70745], [70864, 70873], [71248, 71257], [71360, 71369], [71472, 71481], [71904, 71913], [72016, 72025], [72784, 72793], [73040, 73049], [73120, 73129], [73552, 73561], [92768, 92777], [92864, 92873], [93008, 93017], [120782, 120831], [123200, 123209], [123632, 123641], [124144, 124153], [125264, 125273], [127232, 127242], [130032, 130041]], "intSingleRanges": [[48, 57], [1632, 1641], [1776, 1785], [1984, 1993], [2406, 2415], [2534, 2543], [2662, 2671], [2790, 2799], [2918, 2927], [3046, 3055], [3174, 3183], [3302, 3311], [3430, 3439], [3558, 3567], [3664, 3673], [3792, 3801], [3872, 3881], [4160, 4169], [4240, 4249], [6112, 6121], [6160, 6169], [6470, 6479], [6608, 6617], [6784, 6793], [6800, 6809], [6992, 7001], [7088, 7097], [7232, 7241], [7248, 7257], [42528, 42537], [43216, 43225], [43264, 43273], [43472, 43481], [43504, 43513], [43600, 43609], [44016, 44025], [65296, 65305], [66720, 66729], [68912, 68921], [69734, 69743], [69872, 69881], [69942, 69951], [70096, 70105], [70384, 70393], [70736, 70745], [70864, 70873], [71248, 71257], [71360, 71369], [71472, 71481], [71904, 71913], [72016, 72025], [72784, 72793], [73040, 73049], [73120, 73129], [73552, 73561], [92768, 92777], [92864, 92873], [93008, 93017], [120782, 120831], [123200, 123209], [123632, 123641], [124144, 124153], [125264, 125273], [130032, 130041]], "whitespaceRanges": [[9, 13], [28, 32], [133, 133], [160, 160], [5760, 5760], [8192, 8202], [8232, 8233], [8239, 8239], [8287, 8287], [12288, 12288]], "isdigitCount": 808, "intSingleCount": 680, "suffix7": {"isdigitCount": 808, "intCount": 707, "intSum": 35535, "intXor": 1776}, "prefix7": {"isdigitCount": 808, "intCount": 705, "intSum": 50835, "intXor": 1782}, "pairs": {"alphabetSize": 840, "isdigitCount": 652864, "intCount": 497760, "valueCount": 497760, "valueSum": 23041800, "hash": 544264773}} as DigitOracle

const SHOP = 'https://shop.test'
const ENV_KEYS = ['KT_T_PW', 'KT_T_USER', 'KT_T_SHORT', 'KT_T_EMPTY', 'KT_T_LONG', 'KT_T_EMOJI']
const savedEnv = new Map<string, string | undefined>()

beforeEach(() => {
  savedEnv.clear()
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key)
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

const spec = (variable: string, ...origins: string[]) => ({
  env: variable,
  origins: origins.length > 0 ? origins : [SHOP]
})

const setenv = (name: string, value: string) => {
  process.env[name] = value
}

const thrown = (action: () => unknown): Error => {
  try {
    action()
  } catch (error) {
    return error as Error
  }
  throw new Error('expected action to throw')
}

describe('secrets', () => {
  it('test_parse_origin_normalises_scheme_host_and_port', () => {
    expect(parseOrigin('https://Shop.Test')).toBe('https://shop.test')
    expect(parseOrigin(' https://shop.test/ ')).toBe('https://shop.test')
    expect(parseOrigin('https://shop.test:443')).toBe('https://shop.test')
    expect(parseOrigin('http://shop.test:80')).toBe('http://shop.test')
    expect(parseOrigin('http://127.0.0.1:8080')).toBe('http://127.0.0.1:8080')
    expect(parseOrigin('https://Bücher.example')).toBe('https://xn--bcher-kva.example')
    expect(parseOrigin('http://[::1]:3000')).toBe('http://[::1]:3000')
  })

  it('test_parse_origin_rejects_anything_but_an_origin', () => {
    const badValues: unknown[] = [
      'shop.test',
      'ftp://shop.test',
      'https://',
      'https://shop.test/login',
      'https://shop.test/?a=1',
      'https://shop.test#x',
      'https://user:pw@shop.test',
      'https://*.shop.test',
      '*',
      'https://shop.test:99999',
      'https://shop.test:x',
      'https://bad host.test',
      '',
      3,
      null
    ]
    for (const bad of badValues) {
      expect(() => parseOrigin(bad), String(bad)).toThrow(ConfigError)
    }
  })

  it('test_web_origin_of_page_urls', () => {
    expect(webOrigin('https://Shop.test:443/a/b?c#d')).toBe('https://shop.test')
    expect(webOrigin('http://u:p@127.0.0.1:8080/x')).toBe('http://127.0.0.1:8080')
    for (const url of ['about:blank', 'about:srcdoc', 'data:text/html,x', 'blob:x', '', '::']) {
      expect(webOrigin(url), url).toBeNull()
    }
  })

  it('test_construction_rejects_bad_specs_and_names', () => {
    const badSpecs: unknown[] = [
      'env:PW',
      { env: 'PW' },
      { env: 'PW', origins: [] },
      { env: 'PW', origins: 'https://shop.test' },
      { env: 'PW', origins: ['https://shop.test/login'] },
      { env: 'PW', origins: ['https://*.shop.test'] },
      { env: 'env:PW', origins: [SHOP] },
      { env: '1PW', origins: [SHOP] },
      { origins: [SHOP] },
      { env: 'PW', origins: [SHOP], extra: 1 }
    ]
    for (const bad of badSpecs) {
      const error = thrown(() => new SecretStore({ pw: bad }))
      expect(error).toBeInstanceOf(ConfigError)
      expect(error.message, JSON.stringify(bad)).toContain("'pw'")
    }
    expect(() => new SecretStore({ 'bad name': spec('X') })).toThrow(ConfigError)
    expect(() => new SecretStore({ '': spec('X') })).toThrow(ConfigError)
  })

  it('test_origins_are_normalised_and_judged', () => {
    const store = new SecretStore({
      pw: spec('KT_T_PW', 'https://Shop.test:443/', 'http://localhost:3000')
    })
    expect(store.origins('pw')).toEqual(['https://shop.test', 'http://localhost:3000'])
    expect(store.allows('pw', 'https://shop.test')).toBe(true)
    expect(store.allows('pw', 'http://localhost:3000')).toBe(true)
    for (const other of ['http://shop.test', 'https://evil.test', 'http://localhost', null]) {
      expect(store.allows('pw', other), String(other)).toBe(false)
    }
    expect(store.allows('nope', 'https://shop.test')).toBe(false)
  })

  it('test_resolve_reads_environment_at_call_time', () => {
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    setenv('KT_T_PW', 'first-value')
    expect(store.resolve('pw')).toBe('first-value')
    setenv('KT_T_PW', 'second-value')
    expect(store.resolve('pw')).toBe('second-value')
    expect(store.names).toEqual(['pw'])
    expect(store.has('pw')).toBe(true)
    expect(store.has('nope')).toBe(false)
  })

  it('test_resolve_unknown_name', () => {
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    const error = thrown(() => store.resolve('other'))
    expect(error).toBeInstanceOf(NotFoundError)
    expect(error.message).toContain('other')
  })

  it('test_resolve_unset_or_empty_variable_names_secret_not_value', () => {
    const store = new SecretStore({ pw: spec('KT_T_PW'), empty: spec('KT_T_EMPTY') })
    const error = thrown(() => store.resolve('pw'))
    expect(error).toBeInstanceOf(ConfigError)
    expect(error.message).toContain('pw')
    expect(error.message).toContain('KT_T_PW')
    setenv('KT_T_EMPTY', '')
    expect(() => store.resolve('empty')).toThrow(ConfigError)
  })

  it('test_resolve_refuses_values_too_short_to_redact', () => {
    setenv('KT_T_SHORT', 'a1b')
    setenv('KT_T_PW', 'a1b2')
    const store = new SecretStore({ pin: spec('KT_T_SHORT'), pw: spec('KT_T_PW') })
    const error = thrown(() => store.resolve('pin'))
    expect(error).toBeInstanceOf(ConfigError)
    const message = error.message
    expect(message).toContain('pin')
    expect(message).toContain(String(MIN_REDACT_LENGTH))
    expect(message).not.toContain('a1b')
    expect(store.resolve('pw')).toBe('a1b2')
  })

  it('test_value_forms_lists_raw_and_url_encoded_spellings', () => {
    expect(valueForms('p@ss word')).toEqual(['p@ss word', 'p%40ss%20word', 'p%40ss+word'])
    expect(valueForms('a/b')).toEqual(['a/b', 'a%2Fb'])
    // a value with nothing to encode is registered once
    expect(valueForms('hunter22')).toEqual(['hunter22'])
  })

  it('test_value_forms_cover_json_and_yaml_quoting', () => {
    const forms = valueForms('Pa"ss\\word-42')
    expect(forms).toContain('Pa\\"ss\\\\word-42')
    expect(valueForms("it's-secret")).toContain("it''s-secret")
  })

  it('test_redact_covers_escaped_spellings_of_secrets_and_extras', () => {
    setenv('KT_T_PW', 'Pa"ss\\word-42')
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    const text = 'note: "Pa\\"ss\\\\word-42: x" and {"v": "Pa\\"ss\\\\word-42"}'
    expect(store.redact(text)).toBe('note: "[secret:pw]: x" and {"v": "[secret:pw]"}')
    const extra = 'say "a\\\\b\\"c-pw"'
    expect(store.redact(extra, ['a\\b"c-pw'])).toBe('say "[redacted]"')
  })

  it('test_redact_covers_url_encoded_forms', () => {
    setenv('KT_T_PW', 'p@ss word')
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    const text = 'GET /login?u=a&p=p%40ss%20word and p%40ss+word and p@ss word'
    expect(store.redact(text)).toBe('GET /login?u=a&p=[secret:pw] and [secret:pw] and [secret:pw]')
    expect(store.redact('typed q&a=1 / q%26a%3D1', ['q&a=1'])).toBe('typed [redacted] / [redacted]')
  })

  it('test_store_is_independent_of_the_source_mapping', () => {
    const refs: Record<string, unknown> = { pw: spec('KT_T_PW') }
    const store = new SecretStore(refs)
    refs.user = spec('KT_T_USER')
    expect(store.names).toEqual(['pw'])
  })

  it('test_redact_replaces_every_occurrence', () => {
    setenv('KT_T_PW', 'hunter22')
    setenv('KT_T_USER', 'alice@example.com')
    const store = new SecretStore({ pw: spec('KT_T_PW'), user: spec('KT_T_USER') })
    const text = 'user=alice@example.com pw=hunter22 again hunter22'
    expect(store.redact(text)).toBe('user=[secret:user] pw=[secret:pw] again [secret:pw]')
  })

  it('test_redact_prefers_longer_values', () => {
    setenv('KT_T_PW', 'pass')
    setenv('KT_T_LONG', 'password123')
    const store = new SecretStore({ pw: spec('KT_T_PW'), long: spec('KT_T_LONG') })
    expect(store.redact('password123 / pass')).toBe('[secret:long] / [secret:pw]')
  })

  it('test_redact_does_not_reprocess_its_own_markers', () => {
    setenv('KT_T_PW', 'secret')
    const store = new SecretStore({ secret: spec('KT_T_PW') })
    expect(store.redact('a secret b')).toBe('a [secret:secret] b')
  })

  it('test_redact_skips_short_and_unresolvable_values', () => {
    const short = 'x'.repeat(MIN_REDACT_LENGTH - 1)
    const exact = 'y'.repeat(MIN_REDACT_LENGTH)
    setenv('KT_T_SHORT', short)
    setenv('KT_T_USER', exact)
    const store = new SecretStore({
      short: spec('KT_T_SHORT'),
      user: spec('KT_T_USER'),
      pw: spec('KT_T_PW')
    })
    const text = `${short} ${exact}`
    expect(store.redact(text)).toBe(`${short} [secret:user]`)
  })

  it('test_redact_reflects_environment_changes', () => {
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    expect(store.redact('old-value new-value')).toBe('old-value new-value')
    setenv('KT_T_PW', 'old-value')
    expect(store.redact('old-value new-value')).toBe('[secret:pw] new-value')
    setenv('KT_T_PW', 'new-value')
    expect(store.redact('old-value new-value')).toBe('old-value [secret:pw]')
  })

  it('test_redact_extra_values', () => {
    setenv('KT_T_PW', 'hunter22')
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    const text = 'typed s3cret! and hunter22 and ab and hunter22x'
    const out = store.redact(text, ['s3cret!', 'ab', '', 'hunter22'])
    expect(out).toBe('typed [redacted] and [secret:pw] and ab and [secret:pw]x')
  })

  it('test_redact_handles_regex_metacharacters', () => {
    setenv('KT_T_PW', 'a.b*c(d)')
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    expect(store.redact('axbxc a.b*c(d)')).toBe('axbxc [secret:pw]')
  })

  it('test_redact_with_nothing_to_redact', () => {
    const store = new SecretStore({})
    expect(store.redact('plain text')).toBe('plain text')
    expect(store.redact('')).toBe('')
    expect(store.names).toEqual([])
  })

  // ------------------------------------------------------------------ own tests (not KT names)

  it('own: unicode origins, idna, ipv6 canonicalization and fixed error text match oracle', () => {
    expect(parseOrigin('https://例子.测试:8443')).toBe('https://xn--fsqu00a.xn--0zwm56d:8443')
    expect(parseOrigin('https://shop.test.')).toBe('https://shop.test')
    expect(parseOrigin('https://[::ffff:1.2.3.4]')).toBe('https://[::ffff:1.2.3.4]')
    expect(parseOrigin('https://shop.test:0')).toBe('https://shop.test:0')
    expect(webOrigin('https://[2001:0db8::1]:443/')).toBe('https://[2001:db8::1]')
    expect(webOrigin('https://Bücher.example:443/')).toBe('https://xn--bcher-kva.example')

    const messages: Array<[unknown, string]> = [
      ['shop.test', "origin 'shop.test': give only scheme, host and port, without a path"],
      ['ftp://shop.test', "origin 'ftp://shop.test': the scheme must be http or https"],
      ['https://', "origin 'https://': there is no host"],
      [
        'https://user:pw@shop.test',
        "origin 'https://user:pw@shop.test': credentials are not allowed"
      ],
      ['https://*.shop.test', "origin 'https://*.shop.test': wildcards are not supported"],
      ['https://shop.test:99999', "origin 'https://shop.test:99999': Port out of range 0-65535"],
      [
        'https://shop.test:x',
        "origin 'https://shop.test:x': Port could not be cast to integer value as 'x'"
      ],
      ['https://bad host.test', "origin 'https://bad host.test': invalid host 'bad host.test'"],
      ['', "'' is not an origin like 'https://site.example'"],
      [3, "3 is not an origin like 'https://site.example'"],
      [null, "None is not an origin like 'https://site.example'"]
    ]
    for (const [bad, expected] of messages) {
      expect(thrown(() => parseOrigin(bad)).message, String(bad)).toBe(expected)
    }
    expect(pyRepr("a'b")).toBe('"a\'b"')
    expect(pyRepr('a"b')).toBe("'a\"b'")
    expect(pyRepr('a\'b"c')).toBe("'a\\'b\"c'")
  })

  it('own: unicode value forms match oracle', () => {
    expect(valueForms('你好 世界')).toEqual([
      '你好 世界',
      '%E4%BD%A0%E5%A5%BD%20%E4%B8%96%E7%95%8C',
      '%E4%BD%A0%E5%A5%BD+%E4%B8%96%E7%95%8C',
      '\\u4f60\\u597d \\u4e16\\u754c'
    ])
    expect(valueForms('😀😀😀😀')).toEqual([
      '😀😀😀😀',
      '%F0%9F%98%80%F0%9F%98%80%F0%9F%98%80%F0%9F%98%80',
      '\\ud83d\\ude00\\ud83d\\ude00\\ud83d\\ude00\\ud83d\\ude00'
    ])
    expect(valueForms('a+b~c_d.e-f!*()')).toEqual(['a+b~c_d.e-f!*()', 'a%2Bb~c_d.e-f%21%2A%28%29'])
    expect(valueForms('１２３ ４５')).toEqual([
      '１２３ ４５',
      '%EF%BC%91%EF%BC%92%EF%BC%93%20%EF%BC%94%EF%BC%95',
      '%EF%BC%91%EF%BC%92%EF%BC%93+%EF%BC%94%EF%BC%95',
      '\\uff11\\uff12\\uff13 \\uff14\\uff15'
    ])
  })

  it('own: code-point length redaction of emoji and CJK overlapping secrets matches oracle', () => {
    setenv('KT_T_EMOJI', '😀😀😀😀')
    const emojiStore = new SecretStore({ pw: spec('KT_T_EMOJI') })
    expect(emojiStore.redact('pre 😀😀😀😀 post 😀😀😀')).toBe('pre [secret:pw] post 😀😀😀')
    setenv('KT_T_PW', 'p@ss word')
    setenv('KT_T_USER', '你好世界')
    const store = new SecretStore({
      user: spec('KT_T_USER'),
      pw: spec('KT_T_PW')
    })
    expect(store.redact('你好世界 p%40ss%20word p@ss word 😀你好世界')).toBe(
      '[secret:user] [secret:pw] [secret:pw] 😀[secret:user]'
    )
    expect(store.redact('typed 好世界😀 and 你好世界', ['好世界😀', '😀'])).toBe(
      'typed [redacted] and [secret:user]'
    )
  })

  it('own: 100000-character worst inputs stay linear (<1000ms)', () => {
    setenv('KT_T_PW', 'hunter22')
    const store = new SecretStore({ pw: spec('KT_T_PW') })
    const text = ('x'.repeat(9) + 'hunter22').repeat(10000)
    expect(text.length).toBeGreaterThanOrEqual(100000)
    let started = performance.now()
    expect(store.redact(text).length).toBeGreaterThan(100000)
    expect(performance.now() - started).toBeLessThan(1000)

    const hugePath = 'https://shop.test/' + 'a'.repeat(120000)
    started = performance.now()
    expect(() => parseOrigin(hugePath)).toThrow(ConfigError)
    expect(performance.now() - started).toBeLessThan(1000)

    const hugeHost = 'https://' + 'a'.repeat(100000) + '.example'
    started = performance.now()
    expect(() => parseOrigin(hugeHost)).toThrow(ConfigError)
    expect(performance.now() - started).toBeLessThan(1000)

    const hugeValue = 'a b/😀"'.repeat(25000)
    started = performance.now()
    expect(valueForms(hugeValue).length).toBeGreaterThan(0)
    expect(performance.now() - started).toBeLessThan(1000)
  })

  it('own: isolated surrogates fail closed in quote at secret and extra positions, page text passes through', () => {
    const surrogate = '\ud800'
    const message = (position: number) =>
      `'utf-8' codec can't encode character '\\ud800' in position ${position}: surrogates not allowed`
    expect(() => valueForms(surrogate)).toThrow('secret redaction failed')
    expect(() => valueForms('ab' + surrogate + 'cd')).toThrow('secret redaction failed')
    expect(() => valueForms('abc' + surrogate + 'def')).toThrow('secret redaction failed')
    setenv('KT_T_PW', 'hunter22')
    const pageStore = new SecretStore({ pw: spec('KT_T_PW') })
    expect(pageStore.redact('page ' + surrogate + ' text')).toBe('page ' + surrogate + ' text')
    expect(() => pageStore.redact('page text', ['abc' + surrogate + 'def'])).toThrow(
      'secret redaction failed'
    )
    expect(() => pageStore.redact('page text', [surrogate + 'xyz'])).toThrow(
      'secret redaction failed'
    )
  })

  it('own: Python 3.13.12 str.isdigit()/int() parity over all code points and two-char combinations (diff = 0)', () => {
    expect(DIGIT_ORACLE.python).toBe('3.13.12')
    expect(DIGIT_ORACLE.unicode).toBe('15.1.0')
    const inRanges = (ranges: number[][], cp: number): boolean => {
      let low = 0
      let high = ranges.length - 1
      while (low <= high) {
        const mid = (low + high) >> 1
        if (cp < ranges[mid][0]) high = mid - 1
        else if (cp > ranges[mid][1]) low = mid + 1
        else return true
      }
      return false
    }
    const oracleStrip = (text: string): string => {
      const chars = Array.from(text)
      const isIntSpace = (cp: number) =>
        inRanges(DIGIT_ORACLE.whitespaceRanges, cp) && !(cp >= 0x1c && cp <= 0x1f)
      let start = 0
      let end = chars.length
      while (start < end && isIntSpace(chars[start].codePointAt(0)!)) start += 1
      while (end > start && isIntSpace(chars[end - 1].codePointAt(0)!)) end -= 1
      return chars.slice(start, end).join('')
    }
    const expectedIntAccept = (text: string): boolean => {
      const stripped = oracleStrip(text)
      if (stripped === '') return false
      const chars = Array.from(stripped)
      let index = 0
      if (chars[0] === '+' || chars[0] === '-') index += 1
      if (index >= chars.length) return false
      let digits = 0
      let previousDigit = false
      for (let i = index; i < chars.length; i += 1) {
        if (chars[i] === '_') {
          if (!previousDigit || i === chars.length - 1) return false
          previousDigit = false
          continue
        }
        if (!inRanges(DIGIT_ORACLE.intSingleRanges, chars[i].codePointAt(0)!)) return false
        digits += 1
        previousDigit = true
      }
      return digits > 0 && previousDigit && digits <= 4300
    }

    let diffSingleDigit = 0
    let diffSingleInt = 0
    let diffSuffixDigit = 0
    let diffPrefixDigit = 0
    let diffSuffixInt = 0
    let diffPrefixInt = 0
    let suffixDigit = 0
    let prefixDigit = 0
    let suffixInt = 0
    let prefixInt = 0
    let suffixSum = 0
    let suffixXor = 0
    let prefixSum = 0
    let prefixXor = 0
    for (let cp = 0; cp <= 0x10ffff; cp += 1) {
      const ch = String.fromCodePoint(cp)
      const expectedDigit = inRanges(DIGIT_ORACLE.isdigitRanges, cp)
      if (pyIsDigitString(ch) !== expectedDigit) diffSingleDigit += 1
      const single = pyIntStatus(ch)
      if (single.accepted !== inRanges(DIGIT_ORACLE.intSingleRanges, cp)) diffSingleInt += 1
      if (pyIsDigitString(ch + '7') !== expectedDigit) diffSuffixDigit += 1
      if (pyIsDigitString('7' + ch) !== expectedDigit) diffPrefixDigit += 1
      if (pyIsDigitString(ch + '7')) suffixDigit += 1
      if (pyIsDigitString('7' + ch)) prefixDigit += 1
      const suffix = ch + '7'
      const suffixResult = pyIntStatus(suffix)
      if (suffixResult.accepted !== expectedIntAccept(suffix)) diffSuffixInt += 1
      if (suffixResult.accepted) {
        suffixInt += 1
        suffixSum += suffixResult.value!
        suffixXor ^= cp
      }
      const prefix = '7' + ch
      const prefixResult = pyIntStatus(prefix)
      if (prefixResult.accepted !== expectedIntAccept(prefix)) diffPrefixInt += 1
      if (prefixResult.accepted) {
        prefixInt += 1
        prefixSum += prefixResult.value!
        prefixXor ^= cp
      }
    }
    expect(diffSingleDigit).toBe(0)
    expect(diffSingleInt).toBe(0)
    expect(diffSuffixDigit).toBe(0)
    expect(diffPrefixDigit).toBe(0)
    expect(diffSuffixInt).toBe(0)
    expect(diffPrefixInt).toBe(0)
    expect(suffixDigit).toBe(DIGIT_ORACLE.suffix7.isdigitCount)
    expect(prefixDigit).toBe(DIGIT_ORACLE.prefix7.isdigitCount)
    expect(suffixInt).toBe(DIGIT_ORACLE.suffix7.intCount)
    expect(prefixInt).toBe(DIGIT_ORACLE.prefix7.intCount)
    expect(suffixSum).toBe(DIGIT_ORACLE.suffix7.intSum)
    expect(prefixSum).toBe(DIGIT_ORACLE.prefix7.intSum)
    expect(suffixXor).toBe(DIGIT_ORACLE.suffix7.intXor)
    expect(prefixXor).toBe(DIGIT_ORACLE.prefix7.intXor)

    const alphabet: number[] = []
    for (const ranges of [DIGIT_ORACLE.isdigitRanges, DIGIT_ORACLE.whitespaceRanges])
      for (const [start, end] of ranges) for (let cp = start; cp <= end; cp += 1) alphabet.push(cp)
    alphabet.push('+'.codePointAt(0)!, '-'.codePointAt(0)!, '_'.codePointAt(0)!)
    const codes = [...new Set(alphabet)].sort((a, b) => a - b)
    expect(codes.length).toBe(DIGIT_ORACLE.pairs.alphabetSize)
    let diffPairDigit = 0
    let diffPairInt = 0
    let pairDigit = 0
    let pairInt = 0
    let pairValueCount = 0
    let pairValueSum = 0
    let pairHash = 0
    for (const a of codes) {
      for (const b of codes) {
        const text = String.fromCodePoint(a) + String.fromCodePoint(b)
        const expectedDigit =
          inRanges(DIGIT_ORACLE.isdigitRanges, a) && inRanges(DIGIT_ORACLE.isdigitRanges, b)
        if (pyIsDigitString(text) !== expectedDigit) diffPairDigit += 1
        if (pyIsDigitString(text)) pairDigit += 1
        const result = pyIntStatus(text)
        if (result.accepted !== expectedIntAccept(text)) diffPairInt += 1
        if (result.accepted) {
          pairInt += 1
          pairValueCount += 1
          pairValueSum += result.value!
          pairHash = (pairHash * 131 + (a * 1000003 + b)) % 1000000007
        }
      }
    }
    expect(diffPairDigit).toBe(0)
    expect(diffPairInt).toBe(0)
    expect(pairDigit).toBe(DIGIT_ORACLE.pairs.isdigitCount)
    expect(pairInt).toBe(DIGIT_ORACLE.pairs.intCount)
    expect(pairValueCount).toBe(DIGIT_ORACLE.pairs.valueCount)
    expect(pairValueSum).toBe(DIGIT_ORACLE.pairs.valueSum)
    expect(pairHash).toBe(DIGIT_ORACLE.pairs.hash)
  }, 60_000)
})
