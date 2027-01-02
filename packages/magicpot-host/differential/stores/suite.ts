/**
 * The three stores (target schemes, custom skills, quick apps) as a suite of the differential
 * fuzzer: the old TypeScript classes against the stores talking to the program under test, on the
 * random trees of generate.ts with the random actions of actions.ts. The reference program is the
 * old classes behind the host's protocol (referenceHost.ts); the real program is A's.
 *   node packages/magicpot-host/differential/run.mjs --program reference --count 100 --seed 7 --out <dir>
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { DEFAULT_CONFIG, type Config } from '../../../app/src/shared/config/config'
import { DEFAULT_BUILD_ENV, type BuildEnv } from '../../../app/src/shared/config/buildEnv'
import type { RustHostClient } from '../../../app/src/main/rustHost/types'
import { TargetSchemeFSCli } from '../../../app/src/main/targetScheme/fs'
import { CustomSkillFSCli } from '../../../app/src/main/customSkill/fs'
import { QAppFSCli } from '../../../app/src/main/qApp/fs'
import { TargetSchemeStore } from '../../../app/src/main/targetScheme/store'
import { CustomSkillStore } from '../../../app/src/main/customSkill/store'
import { QAppStore } from '../../../app/src/main/qApp/store'
import type { Suite } from '../suite'
import { Rng } from '../rng'
import type { Layout } from './generate'
import { cfgText, generateLayout, workflowText } from './generate'
import { generateActions, type Api } from './actions'
import { METHODS, ReferenceHost } from './referenceHost'

declare global {
  var __differentialRustHostClient: RustHostClient | undefined
}

const ENGINE_ENV = 'MAGICPOT_RUST_HOST_ENGINE'
const config = DEFAULT_CONFIG as Config

/** The build environment of one materialized root, the way the tool passes it to both sides. */
export function buildEnvFor(root: string): BuildEnv {
  return {
    ...DEFAULT_BUILD_ENV,
    env: { ...DEFAULT_BUILD_ENV.env, build: 'prod', packageVersion: 'test' },
    pathMap: { resources: root, file: path.join(root, 'file'), data: path.join(root, 'data') }
  }
}

function oldApi(env: BuildEnv): Api {
  return {
    scheme: new TargetSchemeFSCli(config, env),
    skill: new CustomSkillFSCli(config, env),
    qapp: new QAppFSCli(config, env)
  }
}

function newApi(env: BuildEnv): Api {
  return {
    scheme: new TargetSchemeStore(config, env),
    skill: new CustomSkillStore(config, env),
    qapp: new QAppStore(config, env)
  }
}

/** `--timing N`: how long listing N quick apps takes, old class against the store. */
async function timing(
  root: string,
  client: RustHostClient,
  n: number
): Promise<Record<string, unknown>> {
  const rng = new Rng(1)
  const qapps = path.join(root, 'data', 'qApps')
  await fs.mkdir(qapps, { recursive: true })
  for (let i = 0; i < n; i++) {
    await fs.writeFile(path.join(qapps, `app-${i}.qacfg.json`), cfgText(rng))
    await fs.writeFile(path.join(qapps, `app-${i}.prompt.json`), workflowText(rng))
    await fs.writeFile(
      path.join(qapps, `app-${i}.manifest.json`),
      JSON.stringify({ name: `App ${i}`, version: '1.0.0', source: 'local' }, null, 2)
    )
  }
  globalThis.__differentialRustHostClient = client
  const env = buildEnvFor(root)
  const apiOld = oldApi(env)
  const apiNew = newApi(env)
  const runs = 15
  const measure = async (
    run: () => Promise<unknown>
  ): Promise<{ median: number; mean: number; min: number }> => {
    const samples: number[] = []
    for (let i = 0; i < runs; i++) {
      const started = performance.now()
      await run()
      samples.push(performance.now() - started)
    }
    samples.sort((a, b) => a - b)
    return {
      median: Math.round(samples[Math.floor(samples.length / 2)] * 100) / 100,
      mean: Math.round((samples.reduce((s, v) => s + v, 0) / samples.length) * 100) / 100,
      min: Math.round(samples[0] * 100) / 100
    }
  }
  await apiOld.qapp.listQAppKeys()
  await apiNew.qapp.listQAppKeys()
  return {
    quickApps: n,
    runs,
    old: await measure(() => apiOld.qapp.listQAppKeys()),
    new: await measure(() => apiNew.qapp.listQAppKeys()),
    msPerRun: true
  }
}

const suite: Suite<Api, Layout> = {
  name: 'stores',
  generate: generateLayout,
  actions: generateActions,
  // The store reaches the program through the shim the bundle puts in place of the client module.
  sides(roots, client) {
    globalThis.__differentialRustHostClient = client
    return { old: oldApi(buildEnvFor(roots.old)), next: newApi(buildEnvFor(roots.new)) }
  },
  start() {
    // The bridge asks the host only on Windows; the reference is TypeScript and runs anywhere, so
    // the harness says it is Windows. Without this the stores would run the old classes on both
    // sides on another system and prove nothing.
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
    process.env[ENGINE_ENV] = 'rust'
  },
  timing,
  reference: ({ file, data }) => ({
    handler: new ReferenceHost(config, {
      ...DEFAULT_BUILD_ENV,
      env: { ...DEFAULT_BUILD_ENV.env, build: 'prod', packageVersion: 'test' },
      pathMap: { resources: '', file, data }
    }),
    methods: METHODS
  })
}

export default suite
