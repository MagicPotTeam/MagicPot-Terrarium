import React from 'react'
import { act, render } from '@testing-library/react'
import { Provider } from 'react-redux'
import { configureStore } from '@reduxjs/toolkit'
import { describe, expect, it } from 'vitest'

import comfyProcessSlice, { addOutput, setIsRunning } from '../slices/comfyProcess'
import { useComfyProcessSelector } from './comfyProcess'

const createComfyProcessStore = () =>
  configureStore({
    reducer: {
      [comfyProcessSlice.name]: comfyProcessSlice.reducer
    }
  })

/** Stands for a consumer that never shows the log (like AutoStartLocalComfyUI or StatusBar). */
const NarrowConsumer = ({
  renders,
  onIsRunning
}: {
  renders: { count: number }
  onIsRunning: (isRunning: boolean) => void
}) => {
  renders.count += 1
  const isRunning = useComfyProcessSelector((s) => s.isRunning)
  onIsRunning(isRunning)
  return <div data-testid="narrow-consumer">{isRunning ? 'running' : 'stopped'}</div>
}

/** Stands for the ComfyUI console, which does display the log. */
const LogConsumer = ({ renders }: { renders: { count: number } }) => {
  renders.count += 1
  const lines = useComfyProcessSelector((s) => s.output)
  return (
    <div data-testid="log-consumer">
      {lines.map((line, index) => (
        <span key={index}>{line}</span>
      ))}
    </div>
  )
}

describe('comfyProcess hook subscriptions', () => {
  it('does not re-render a non-log consumer when a ComfyUI log line is added', () => {
    const store = createComfyProcessStore()
    const narrowRenders = { count: 0 }
    const logRenders = { count: 0 }

    render(
      <Provider store={store}>
        <NarrowConsumer renders={narrowRenders} onIsRunning={() => undefined} />
        <LogConsumer renders={logRenders} />
      </Provider>
    )
    expect(narrowRenders.count).toBe(1)
    expect(logRenders.count).toBe(1)

    // A log line replaces the slice's output array: the console re-renders, the other does not.
    act(() => {
      store.dispatch(addOutput('ComfyUI ready'))
    })
    expect(narrowRenders.count).toBe(1)
    expect(logRenders.count).toBe(2)

    act(() => {
      store.dispatch(addOutput('Another log line'))
    })
    expect(narrowRenders.count).toBe(1)
    expect(logRenders.count).toBe(3)
  })

  it('still re-renders a narrow consumer when its selected field changes', () => {
    const store = createComfyProcessStore()
    const seen: boolean[] = []
    const renders = { count: 0 }

    render(
      <Provider store={store}>
        <NarrowConsumer renders={renders} onIsRunning={(isRunning) => seen.push(isRunning)} />
      </Provider>
    )
    expect(renders.count).toBe(1)
    expect(seen).toEqual([false])

    act(() => {
      store.dispatch(setIsRunning(true))
    })
    expect(renders.count).toBe(2)
    expect(seen[seen.length - 1]).toBe(true)

    // Log lines keep flowing after that: still no re-render of the narrow consumer.
    act(() => {
      store.dispatch(addOutput('log line after start'))
    })
    expect(renders.count).toBe(2)
  })
})
