import { runLocalExtractPipeline } from './localImageExtractPipeline'
import type {
  LocalImageExtractWorkerRequest,
  LocalImageExtractWorkerResponse
} from './localImageExtractWorkerProtocol'

function isWorkerScope(): boolean {
  const scope = globalThis as unknown as {
    document?: Document
    postMessage?: unknown
    addEventListener?: unknown
  }
  return (
    typeof scope.document === 'undefined' &&
    typeof scope.postMessage === 'function' &&
    typeof scope.addEventListener === 'function'
  )
}

export function handleLocalImageExtractWorkerRequest(request: LocalImageExtractWorkerRequest): {
  response: LocalImageExtractWorkerResponse
  transfer: Transferable[]
} {
  try {
    const result = runLocalExtractPipeline(
      new Uint8ClampedArray(request.buffer),
      request.width,
      request.height
    )
    const trimmed = result.trimmed
    // trimmed is always a fresh array that owns its whole buffer, so it can be transferred.
    const trimmedBuffer = trimmed ? (trimmed.buffer as ArrayBuffer) : null
    return {
      response: { type: 'result', result: { ...result, trimmed: trimmedBuffer } },
      transfer: trimmedBuffer ? [trimmedBuffer] : []
    }
  } catch (error) {
    return {
      response: {
        type: 'error',
        message: error instanceof Error ? error.message : String(error)
      },
      transfer: []
    }
  }
}

if (isWorkerScope()) {
  const scope = globalThis as unknown as {
    addEventListener: (
      type: 'message',
      listener: (event: MessageEvent<LocalImageExtractWorkerRequest>) => void
    ) => void
    postMessage: (message: LocalImageExtractWorkerResponse, transfer: Transferable[]) => void
  }
  scope.addEventListener('message', (event) => {
    const request = event.data
    if (!request || request.type !== 'run-local-extract') return
    const { response, transfer } = handleLocalImageExtractWorkerRequest(request)
    scope.postMessage(response, transfer)
  })
}
