import { describe, expect, it } from 'vitest'

import { keepLoopbackDirect } from './loopbackProxy'

describe('loopback stays away from a proxy named in the environment', () => {
  it.each([
    {},
    { PATH: 'x' },
    { NO_PROXY: 'example.test' },
    { HTTP_PROXY: '' },
    { FTP_PROXY: 'http://proxy:1' },
    { HTTPS_PROXY: 'http://proxy:1', NO_PROXY: '127.0.0.1' },
    { HTTPS_PROXY: 'http://proxy:1', no_proxy: '*' }
  ])('adds nothing to %j', (env) => {
    expect(keepLoopbackDirect(env)).toBe(env)
  })

  it.each(['HTTP_PROXY', 'https_proxy', 'All_Proxy'])('adds the two where %s names one', (name) => {
    const env = { [name]: 'http://proxy:1' }
    expect(keepLoopbackDirect(env)).toEqual({ ...env, NO_PROXY: '127.0.0.1,localhost' })
    expect(env).toEqual({ [name]: 'http://proxy:1' })
  })

  it('keeps what was listed, in every spelling that is there', () => {
    const env = { HTTP_PROXY: 'http://proxy:1', no_proxy: 'a.test, localhost', NO_PROXY: 'b.test' }
    expect(keepLoopbackDirect(env)).toEqual({
      HTTP_PROXY: 'http://proxy:1',
      no_proxy: 'a.test,localhost,127.0.0.1',
      NO_PROXY: 'a.test,localhost,127.0.0.1'
    })
  })
})
