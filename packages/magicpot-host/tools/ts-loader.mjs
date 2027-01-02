// Node loader hook: resolves extensionless relative imports to their .ts file so the
// legacy TypeScript sources can be executed directly by node for reference generation.
import { register } from 'node:module'

register('./ts-hooks.mjs', import.meta.url)
