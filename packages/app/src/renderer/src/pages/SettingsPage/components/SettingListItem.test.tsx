import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SettingListItem } from './SettingListItem'

/** Longer than the row's 180 ms collapse, so the exit transition has finished. */
const waitForCollapse = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 260))
  })

type Lifecycle = { onMount: () => void; onUnmount: () => void }

/** Editor content with its own state, standing in for work started inside a row. */
const Probe: React.FC<Lifecycle> = ({ onMount, onUnmount }) => {
  const [count, setCount] = React.useState(0)
  React.useEffect(() => {
    onMount()
    return onUnmount
  }, [onMount, onUnmount])
  return (
    <button type="button" onClick={() => setCount((value) => value + 1)}>
      {`Clicked ${count}`}
    </button>
  )
}

const Harness: React.FC<Lifecycle & { keepMounted?: boolean }> = ({ keepMounted, ...probe }) => {
  const [expanded, setExpanded] = React.useState(false)
  return (
    <SettingListItem
      title="Row"
      keepMounted={keepMounted}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    >
      <Probe {...probe} />
    </SettingListItem>
  )
}

describe('SettingListItem editor lifetime', () => {
  it('keeps an opened editor and its state mounted through a collapse when keepMounted is set', async () => {
    const onMount = vi.fn()
    const onUnmount = vi.fn()
    const { container } = render(<Harness keepMounted onMount={onMount} onUnmount={onUnmount} />)
    const header = screen.getByRole('button', { name: 'Row' })

    // A row that was never opened does not build its editor.
    expect(onMount).not.toHaveBeenCalled()
    expect(screen.queryByText('Clicked 0')).toBeNull()

    fireEvent.click(header)
    expect(header).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Clicked 0' }))
    expect(onMount).toHaveBeenCalledOnce()

    fireEvent.click(header)
    await waitForCollapse()
    expect(header).toHaveAttribute('aria-expanded', 'false')
    // The exit transition finished: the editor is hidden, not removed.
    expect(container.querySelector('.MuiCollapse-hidden')).not.toBeNull()
    expect(onUnmount).not.toHaveBeenCalled()
    expect(screen.getByText('Clicked 1')).toBeInTheDocument()

    fireEvent.click(header)
    expect(screen.getByRole('button', { name: 'Clicked 1' })).toBeInTheDocument()
    expect(onMount).toHaveBeenCalledOnce()
  })

  it('removes the editor after a collapse by default', async () => {
    const onMount = vi.fn()
    const onUnmount = vi.fn()
    render(<Harness onMount={onMount} onUnmount={onUnmount} />)
    const header = screen.getByRole('button', { name: 'Row' })

    fireEvent.click(header)
    expect(onMount).toHaveBeenCalledOnce()
    fireEvent.click(header)
    await waitFor(() => expect(onUnmount).toHaveBeenCalledOnce())
    expect(screen.queryByText('Clicked 0')).toBeNull()
  })
})
