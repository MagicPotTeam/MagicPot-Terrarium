/**
 * Ported from KohakuTerrarium v2.2.7 `src/kohakuterrarium/browser/read.py` (commit
 * 3bd6d3ae9db980d57e481ed0de11d73f64c7eace), KohakuTerrarium License 1.0; modified for MagicPot
 * (TypeScript port).
 */
/**
 * B3h-5b: port of KT v2.2.7 browser/read.py. One-shot page read: launch, read, close.
 * MagicPot requires injected Driver and SessionProxy factory (no Playwright/FilteringProxy defaults).
 */
import { BrowserOptions } from './agentThreadBrowserOptions'
import type { ExternalCheck } from './agentThreadBrowserPolicy'
import type { Driver } from './agentThreadBrowserProtocol'
import type { ProxyFactory, SessionLogger } from './agentThreadBrowserSessionLifecycle'
import type { BatchRuntime } from './agentThreadBrowserActions'
import type { CpuOffload } from './agentThreadBrowserCpuOffload'
import { BrowserSession } from './agentThreadBrowserSession'
import { READ_MAX_CHARS, PageRead } from './agentThreadBrowserSessionReading'

export type ReadPageInjection = {
  driver: Driver
  proxyFactory: ProxyFactory
  logger: SessionLogger
  cpuOffload: CpuOffload
  externalCheck?: ExternalCheck | null
  runtime?: BatchRuntime
  closeStageTimeout?: number
  closeTimeout?: number
  settleGrace?: number
  tokenHex?: (bytes: number) => string
  batchDeadlineS?: (timeout: number) => number
}

/** Read `url` in a browser of its own, closed before returning (KT read.read_page). */
export async function readPage(
  url: string,
  options: BrowserOptions = BrowserOptions.fromMapping({}),
  injection: ReadPageInjection,
  readOptions: { maxChars?: number | bigint; signal?: AbortSignal } = {}
): Promise<PageRead> {
  const session = new BrowserSession(options, {
    driver: injection.driver,
    proxyFactory: injection.proxyFactory,
    externalCheck: injection.externalCheck ?? null,
    logger: injection.logger,
    cpuOffload: injection.cpuOffload,
    runtime: injection.runtime,
    closeStageTimeout: injection.closeStageTimeout,
    closeTimeout: injection.closeTimeout,
    settleGrace: injection.settleGrace,
    tokenHex: injection.tokenHex,
    batchDeadlineS: injection.batchDeadlineS
  })
  try {
    return await session.read_page(url, {
      maxChars: readOptions.maxChars === undefined ? READ_MAX_CHARS : readOptions.maxChars,
      signal: readOptions.signal
    })
  } finally {
    await session.close()
  }
}
