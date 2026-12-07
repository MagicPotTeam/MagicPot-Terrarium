import Ajv, { type ValidateFunction } from 'ajv'

// Module-scope Ajv validators used to compile while the main bundle was being
// evaluated, which put about a quarter second of schema compilation in front of
// app 'ready'. lazyValidator defers each compile to the validator's first use,
// and the two shared instances below compile Ajv's meta-schema once each
// instead of once per module.
//
// Use these only for static, module-scope schemas. Ajv keeps every compiled
// schema object for the instance's lifetime, so per-call compiles of fresh
// schema objects must stay on their own instances, and the registry below would
// grow with them.

let strictAjv: Ajv | undefined
let looseAjv: Ajv | undefined

/** Shared `{ strict: true, ownProperties: true }` instance, created on first use. */
export function getStrictAjv(): Ajv {
  return (strictAjv ??= new Ajv({ strict: true, ownProperties: true }))
}

/** Shared `{ strict: false, ownProperties: true }` instance, created on first use. */
export function getLooseAjv(): Ajv {
  return (looseAjv ??= new Ajv({ strict: false, ownProperties: true }))
}

const registry: Array<() => unknown> = []

/**
 * Returns a validator that compiles on its first call (or first read of
 * `schema` / `schemaEnv` / `evaluated` / `source`) and then behaves like the
 * compiled one. It fails closed: the first compile error is kept and thrown
 * again on every later call. (Ajv caches a schema before checking it against the
 * meta-schema, so compiling a meta-invalid schema a second time on the same
 * instance would return a validator instead of throwing.) `errors` reads and
 * writes the compiled validator's own `errors`.
 */
export function lazyValidator<T = unknown>(
  compile: () => ValidateFunction<T>
): ValidateFunction<T> {
  let compiled: ValidateFunction<T> | undefined
  let failure: { error: unknown } | undefined
  const resolve = (): ValidateFunction<T> => {
    if (compiled) return compiled
    if (failure) throw failure.error
    try {
      compiled = compile()
    } catch (error) {
      failure = { error }
      throw error
    }
    return compiled
  }
  function validate(
    this: unknown,
    data: unknown,
    dataCxt?: Parameters<ValidateFunction<T>>[1]
  ): boolean {
    return resolve().call(this, data, dataCxt)
  }
  Object.defineProperties(validate, {
    errors: {
      enumerable: true,
      get: () => compiled?.errors ?? null,
      set: (value: ValidateFunction['errors']) => {
        if (compiled) compiled.errors = value
      }
    },
    schema: { enumerable: true, get: () => resolve().schema },
    schemaEnv: { enumerable: true, get: () => resolve().schemaEnv },
    evaluated: { enumerable: true, get: () => resolve().evaluated },
    source: { enumerable: true, get: () => resolve().source }
  })
  registry.push(resolve)
  // The wrapper has the compiled validator's call signature and properties.
  return validate as unknown as ValidateFunction<T>
}

/** Compiles every lazy validator created so far and returns how many there are. Tests only. */
export function compileAllLazyValidatorsForTest(): number {
  for (const resolve of registry) resolve()
  return registry.length
}
