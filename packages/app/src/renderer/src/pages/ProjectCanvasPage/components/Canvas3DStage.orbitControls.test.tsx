import React from 'react'
import { act, render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import * as THREE from 'three'
import type { OrbitControls } from 'three-stdlib'

const fiber = vi.hoisted(() => ({ state: {} as Record<string, unknown>, frame: vi.fn() }))
vi.mock('@react-three/fiber', () => ({
  Canvas: () => null,
  useThree: () => fiber.state,
  useFrame: (callback: () => void, priority: number) => fiber.frame(callback, priority)
}))

import { ViewerOrbitControls } from './Canvas3DStage'

describe('ViewerOrbitControls', () => {
  beforeEach(() => {
    fiber.frame.mockReset()
    const previousControls = { previous: true }
    fiber.state = {
      camera: new THREE.PerspectiveCamera(),
      gl: { domElement: document.createElement('canvas') },
      events: { connected: document.createElement('div') },
      invalidate: vi.fn(),
      controls: previousControls,
      get: () => fiber.state,
      set: (patch: Record<string, unknown>) => Object.assign(fiber.state, patch)
    }
  })

  it('preserves viewer input settings, default target and demand rendering, then disposes', () => {
    const previousControls = fiber.state.controls
    const view = render(<ViewerOrbitControls />)
    const controls = fiber.state.controls as OrbitControls
    expect(controls.object).toBe(fiber.state.camera)
    expect(controls.domElement).toBe((fiber.state.events as { connected: HTMLElement }).connected)
    expect(controls.target.toArray()).toEqual([0, 0, 0])
    expect([controls.enablePan, controls.enableZoom, controls.enableRotate]).toEqual([
      true,
      true,
      true
    ])
    expect(controls.enableDamping).toBe(false)
    expect([controls.minDistance, controls.maxDistance]).toEqual([1, 10])
    expect(controls.mouseButtons).toEqual({
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.PAN,
      RIGHT: THREE.MOUSE.DOLLY
    })
    const [frame, priority] = fiber.frame.mock.lastCall!
    expect(priority).toBe(-1)
    const update = vi.spyOn(controls, 'update')
    frame()
    expect(update).toHaveBeenCalledOnce()
    controls.enabled = false
    frame()
    expect(update).toHaveBeenCalledOnce()
    act(() => controls.dispatchEvent({ type: 'change', target: controls }))
    const invalidate = fiber.state.invalidate
    expect(invalidate).toHaveBeenCalled()
    vi.mocked(invalidate as () => void).mockClear()
    const dispose = vi.spyOn(controls, 'dispose')
    view.unmount()
    expect(dispose).toHaveBeenCalledOnce()
    expect(fiber.state.controls).toBe(previousControls)
    controls.dispatchEvent({ type: 'change', target: controls })
    expect(invalidate).not.toHaveBeenCalled()
  })

  it('reconnects in StrictMode and replaces camera controls without leaking the old default', () => {
    const previousControls = fiber.state.controls
    const view = render(
      <React.StrictMode>
        <ViewerOrbitControls />
      </React.StrictMode>
    )
    const oldControls = fiber.state.controls as OrbitControls
    const dispose = vi.spyOn(oldControls, 'dispose')
    fiber.state.camera = new THREE.PerspectiveCamera()
    view.rerender(
      <React.StrictMode>
        <ViewerOrbitControls />
      </React.StrictMode>
    )
    const newControls = fiber.state.controls as OrbitControls
    expect(newControls).not.toBe(oldControls)
    expect(newControls.object).toBe(fiber.state.camera)
    expect(dispose).toHaveBeenCalledOnce()
    view.unmount()
    expect(fiber.state.controls).toBe(previousControls)
  })
})
