/**
 * For a ComfyUI that MagicPot starts: its nodes reach the key relay on 127.0.0.1, which a proxy
 * named in the environment must not be asked for.
 *
 * Nothing is added where no proxy is named. With any `*_proxy` variable in the environment, Python
 * no longer reads the proxy of the Windows system, and the nodes would lose the internet.
 */
export function keepLoopbackDirect(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const names = Object.keys(env)
  const proxied = names.some(
    (name) => /^(https?|all)_proxy$/i.test(name) && (env[name] ?? '').trim() !== ''
  )
  if (!proxied) return env
  const existing = names.filter((name) => name.toLowerCase() === 'no_proxy')
  // Python prefers the lower-case one where both are there.
  const name = existing.includes('no_proxy') ? 'no_proxy' : (existing[0] ?? 'NO_PROXY')
  const listed = (env[name] ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (listed.includes('*') || listed.includes('127.0.0.1')) return env
  const more = ['127.0.0.1', 'localhost'].filter((host) => !listed.includes(host))
  const result = { ...env }
  for (const one of existing.length > 0 ? existing : [name])
    result[one] = [...listed, ...more].join(',')
  return result
}
