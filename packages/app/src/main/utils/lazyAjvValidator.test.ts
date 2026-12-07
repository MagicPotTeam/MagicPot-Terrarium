import Ajv, { type ValidateFunction } from 'ajv'
import { describe, expect, it, vi } from 'vitest'
import { getLooseAjv, getStrictAjv, lazyValidator } from './lazyAjvValidator'

const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: { name: { type: 'string' } }
} as const

describe('lazyValidator', () => {
  it('compiles on first use only and caches the compiled validator', () => {
    const ajv = new Ajv({ strict: true, ownProperties: true })
    const compile = vi.fn(() => ajv.compile(schema))
    const validate = lazyValidator(compile)
    expect(compile).not.toHaveBeenCalled()
    expect(validate({ name: 'a' })).toBe(true)
    expect(validate({ name: 1 })).toBe(false)
    expect(validate({ name: 'b' })).toBe(true)
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it('gives the same verdicts as the eager validator', () => {
    const eager = new Ajv({ strict: true, ownProperties: true }).compile(schema)
    const lazy = lazyValidator(() => new Ajv({ strict: true, ownProperties: true }).compile(schema))
    for (const value of [
      { name: 'a' },
      { name: 1 },
      {},
      { name: 'a', extra: true },
      null,
      [],
      'x',
      Object.create({ name: 'a' })
    ]) {
      expect(lazy(value)).toBe(eager(value))
      expect(lazy.errors).toEqual(eager.errors)
    }
  })

  it('forwards errors from the compiled validator', () => {
    const validate = lazyValidator(() =>
      new Ajv({ strict: true, ownProperties: true }).compile(schema)
    )
    expect(validate.errors).toBeNull()
    expect(validate({})).toBe(false)
    expect(validate.errors).toEqual([
      expect.objectContaining({ keyword: 'required', params: { missingProperty: 'name' } })
    ])
    expect(getLooseAjv().errorsText(validate.errors)).toBe(
      "data must have required property 'name'"
    )
    expect(validate({ name: 'a' })).toBe(true)
    expect(validate.errors).toBeNull()
    validate({})
    validate.errors = null
    expect(validate.errors).toBeNull()
  })

  it('fails closed: a compile error throws on every call', () => {
    const compile = vi.fn((): ValidateFunction => {
      throw new Error('bad schema')
    })
    const validate = lazyValidator(compile)
    expect(() => validate({ name: 'a' })).toThrow('bad schema')
    expect(() => validate({ name: 'a' })).toThrow('bad schema')
    expect(() => validate.schema).toThrow('bad schema')
    expect(validate.errors).toBeNull()
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it('fails closed on a schema that strict mode rejects', () => {
    const validate = lazyValidator(() =>
      getStrictAjv().compile({ type: 'object', unknownKeyword: true })
    )
    expect(() => validate({})).toThrow(/unknown keyword/)
    expect(() => validate({})).toThrow(/unknown keyword/)
  })

  it('keeps throwing the first compile error and never compiles again', () => {
    let fail = true
    const compile = vi.fn(() => {
      if (fail) throw new Error('not yet')
      return new Ajv().compile(schema)
    })
    const validate = lazyValidator(compile)
    expect(() => validate({ name: 'a' })).toThrow('not yet')
    fail = false
    expect(() => validate({ name: 'a' })).toThrow('not yet')
    expect(compile).toHaveBeenCalledTimes(1)
  })

  it('stays closed for a meta-invalid schema that Ajv would accept on a second compile', () => {
    // Ajv caches the schema before the meta-schema check, so a second compile of the same
    // object on the same instance returns a validator that accepts everything.
    const invalid = { type: 'object', properties: { a: { type: 'string', minLength: -1 } } }
    const validate = lazyValidator(() => getStrictAjv().compile(invalid))
    expect(() => validate({ a: 1 })).toThrow(/schema is invalid/)
    expect(() => validate({ a: 1 })).toThrow(/schema is invalid/)
  })

  it('forwards this, the data context and the compiled properties', () => {
    const inner = Object.assign(
      vi.fn(() => true),
      {
        errors: null,
        schema: { marker: 'schema' },
        schemaEnv: { marker: 'env' },
        evaluated: { props: true },
        source: { validateName: 'v' }
      }
    ) as unknown as ValidateFunction
    const validate = lazyValidator(() => inner)
    const self = { marker: 'this' }
    const root = { x: 1 }
    const cxt = {
      instancePath: '/x',
      parentData: root,
      parentDataProperty: 'x',
      rootData: root,
      dynamicAnchors: {}
    }
    expect(validate.call(self, 1, cxt)).toBe(true)
    expect(vi.mocked(inner).mock.contexts[0]).toBe(self)
    expect(vi.mocked(inner).mock.calls[0]).toEqual([1, cxt])
    expect(validate.schema).toBe(inner.schema)
    expect(validate.schemaEnv).toBe(inner.schemaEnv)
    expect(validate.evaluated).toBe(inner.evaluated)
    expect(validate.source).toBe(inner.source)
  })

  it('keeps type-guard narrowing', () => {
    const validate = lazyValidator(() => getStrictAjv().compile<{ name: string }>(schema))
    const value: unknown = { name: 'typed' }
    if (!validate(value)) throw new Error('expected valid')
    expect(value.name.toUpperCase()).toBe('TYPED')
  })
})

describe('shared Ajv instances', () => {
  it('are created once with the strict and loose option sets', () => {
    expect(getStrictAjv()).toBe(getStrictAjv())
    expect(getLooseAjv()).toBe(getLooseAjv())
    expect(getStrictAjv()).not.toBe(getLooseAjv())
    // The option sets the modules used before sharing resolve to the same options (allErrors: false is the default).
    // defaultMeta is filled in by the first compile, so it is left out.
    const resolved = (ajv: Ajv) => ({
      ...ajv.opts,
      allErrors: Boolean(ajv.opts.allErrors),
      defaultMeta: undefined
    })
    expect(resolved(getStrictAjv())).toEqual(
      resolved(new Ajv({ strict: true, ownProperties: true }))
    )
    expect(resolved(getLooseAjv())).toEqual(
      resolved(new Ajv({ strict: false, ownProperties: true }))
    )
    expect(resolved(getLooseAjv())).toEqual(
      resolved(new Ajv({ ownProperties: true, strict: false }))
    )
    expect(resolved(getLooseAjv())).toEqual(
      resolved(new Ajv({ strict: false, allErrors: false, ownProperties: true }))
    )
    expect(getStrictAjv().opts).toMatchObject({
      strictSchema: true,
      strictTypes: true,
      strictTuples: true,
      ownProperties: true
    })
    expect(getLooseAjv().opts).toMatchObject({
      strictSchema: false,
      strictTypes: false,
      strictTuples: false,
      ownProperties: true
    })
    expect(() => getLooseAjv().compile({ type: 'object', unknownKeyword: true })).not.toThrow()
  })
})
