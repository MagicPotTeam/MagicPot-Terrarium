/** What the main process writes where a key was, in what it records and shows of a task. */
export const MASKED_KEY = '__MAGICPOT_KEY_REMOVED__'

/** Comfy.org's secrets, sent in `extra_data`; their names are not those of a model's key. */
export const COMFY_ORG_SECRET_FIELDS: ReadonlySet<string> = new Set([
  'auth_token_comfy_org',
  'api_key_comfy_org'
])

/** Whether something that is to be submitted was taken from a record that had a key in it. */
export const hasMaskedKey = (value: unknown): boolean =>
  JSON.stringify(value)?.includes(MASKED_KEY) === true
