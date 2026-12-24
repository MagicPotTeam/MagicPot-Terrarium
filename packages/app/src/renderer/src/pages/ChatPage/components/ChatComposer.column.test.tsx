import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MenuItem, ThemeProvider } from '@mui/material'
import { useRef, useState, type ComponentProps } from 'react'
import { theme } from '@renderer/theme'
import enLocale from '@shared/locales/en-US/renderer.json'
import ChatComposer from './ChatComposer'
import { listComposerCommands } from '../composerCommandCatalog'

// Real English strings, so the test reads what a user reads.
const translate = (key: string, options?: Record<string, unknown>) => {
  const value = key
    .split('.')
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      enLocale
    )
  const template =
    typeof value === 'string' ? value : ((options?.defaultValue as string | undefined) ?? key)
  return template.replace(/{{(\w+)}}/g, (_match, name: string) => String(options?.[name] ?? ''))
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }))

describe('column layout', () => {
  type ComposerProps = ComponentProps<typeof ChatComposer>

  function ColumnComposer({
    initialValue = '',
    ...overrides
  }: Partial<ComposerProps> & { initialValue?: string }) {
    const [value, setValue] = useState(initialValue)
    const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null)
    return (
      <ThemeProvider theme={theme}>
        <ChatComposer
          layout="column"
          inputValue={value}
          onInputChange={setValue}
          onSend={vi.fn()}
          onUploadFile={vi.fn()}
          pendingAttachments={[]}
          uploadProgress={{}}
          onRemoveAttachment={vi.fn()}
          isLoading={false}
          onStopGenerating={vi.fn()}
          disabled={false}
          composerInputRef={inputRef}
          onPreviewImage={vi.fn()}
          {...overrides}
        />
      </ThemeProvider>
    )
  }

  const shell = () => screen.getByTestId('chat-composer-shell')
  const input = () => screen.getByTestId('chat-composer-input') as HTMLTextAreaElement
  const moreActions = () => screen.getByRole('button', { name: 'More actions' })
  const sendButton = () => screen.getByRole('button', { name: 'Send Message' })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('ChatComposer column shell', () => {
    it('is one row in one shell: "+", mode chip, textarea, compact button, send', () => {
      render(
        <ColumnComposer
          toolbarSlot={<span data-testid="mode-chip">Image</span>}
          statusSlot={<span data-testid="context-ring" />}
          onCompressContext={vi.fn()}
        />
      )

      const root = screen.getByTestId('chat-composer-root')
      expect(root).toHaveAttribute('data-composer-layout', 'column')
      // Nothing but the shell (and its positioning wrapper) while there are no chips.
      expect(root.children).toHaveLength(1)
      expect(root.firstElementChild?.children).toHaveLength(1)
      expect(root.firstElementChild?.firstElementChild).toBe(shell())

      const order = [
        moreActions(),
        screen.getByTestId('mode-chip'),
        input(),
        screen.getByRole('button', { name: 'Compress context' }),
        sendButton()
      ]
      order.reduce((previous, current) => {
        expect(
          previous.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy()
        return current
      })
      for (const control of order) expect(shell()).toContainElement(control)
      // The Agent column shows the model in its header and passes no model selector.
      expect(screen.queryByTestId('chat-composer-model-selector-slot')).toBeNull()
      expect(screen.queryByTestId('chat-composer-action-bar')).toBeNull()
    })

    it('keeps a model selector it is given inside the row, before Send', () => {
      render(<ColumnComposer modelSelectorSlot={<button type="button">model</button>} />)

      const model = screen.getByRole('button', { name: 'model' })
      expect(shell()).toContainElement(model)
      expect(
        model.compareDocumentPosition(sendButton()) & Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    })

    it('names the textarea with its one-line placeholder and bounds its height at 26px to 128px', () => {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400)
      render(<ColumnComposer initialValue={'a\nb\nc\nd\ne\nf\ng\nh\ni\nj'} />)

      expect(input()).toHaveAttribute('placeholder', 'Message this conversation')
      expect(input()).toHaveAccessibleName('Message this conversation')
      expect(input()).toHaveAttribute('rows', '1')
      expect(input().style.minHeight).toBe('26px')
      expect(input().style.maxHeight).toBe('128px')
      // Taller content is clamped and scrolls inside the textarea.
      expect(input().style.height).toBe('128px')
      expect(input().style.overflowY).toBe('auto')
    })

    it('shows the placeholder as one line that ends with an ellipsis, only while the draft is empty', async () => {
      const user = userEvent.setup()
      render(<ColumnComposer />)

      const label = screen.getByTestId('chat-composer-placeholder')
      expect(label).toHaveTextContent(/^Message this conversation$/)
      expect(label).toHaveAttribute('aria-hidden', 'true')
      const style = getComputedStyle(label)
      expect(style.whiteSpace).toBe('nowrap')
      expect(style.overflow).toBe('hidden')
      expect(style.textOverflow).toBe('ellipsis')
      expect(style.pointerEvents).toBe('none')
      // It lies over the textarea without taking part in the row's layout.
      expect(style.position).toBe('absolute')
      expect(shell()).toContainElement(label)

      await user.type(input(), 'h')
      expect(screen.queryByTestId('chat-composer-placeholder')).toBeNull()
      await user.clear(input())
      expect(screen.getByTestId('chat-composer-placeholder')).toBeInTheDocument()
    })

    it('keeps one line at 26px', () => {
      vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(26)
      render(<ColumnComposer initialValue="one line" />)
      expect(input().style.height).toBe('26px')
    })

    it('marks the shell active while there is a draft or an attachment', async () => {
      const user = userEvent.setup()
      const { unmount } = render(<ColumnComposer />)
      expect(shell()).not.toHaveAttribute('data-active')
      await user.type(input(), 'hi')
      expect(shell()).toHaveAttribute('data-active', 'true')
      await user.clear(input())
      expect(shell()).not.toHaveAttribute('data-active')
      unmount()

      render(
        <ColumnComposer
          pendingAttachments={[{ type: 'file', url: 'file:///notes.txt', fileName: 'notes.txt' }]}
        />
      )
      expect(shell()).toHaveAttribute('data-active', 'true')
    })

    it('opens the existing menu from "More actions" and returns focus to it on Escape', async () => {
      const user = userEvent.setup()
      const upload = vi.fn()
      render(
        <ColumnComposer
          onUploadFile={upload}
          addMenuSlot={() => [<MenuItem key="trace">Start trace</MenuItem>]}
        />
      )

      const button = moreActions()
      expect(button).toHaveAttribute('aria-haspopup', 'menu')
      expect(button).toHaveAttribute('aria-expanded', 'false')
      expect(button).not.toHaveAttribute('aria-controls')

      button.focus()
      await user.keyboard('{Enter}')
      const menu = await screen.findByRole('menu')
      expect(button).toHaveAttribute('aria-expanded', 'true')
      expect(document.getElementById(button.getAttribute('aria-controls') ?? '')).toContainElement(
        menu
      )
      // "Add File" first, then the entries of the slot, with no divider between them.
      expect(Array.from(menu.children).map((item) => item.getAttribute('role'))).toEqual([
        'menuitem',
        'menuitem'
      ])
      const items = within(menu).getAllByRole('menuitem')
      expect(items.map((item) => item.textContent)).toEqual(['Add File', 'Start trace'])

      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      expect(button).toHaveAttribute('aria-expanded', 'false')
      expect(button).toHaveFocus()

      await user.click(button)
      await user.click(await screen.findByRole('menuitem', { name: 'Add File' }))
      expect(upload).toHaveBeenCalledTimes(1)
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    })

    it('sends with the button or Enter only when there is something to send', async () => {
      const user = userEvent.setup()
      const onSend = vi.fn()
      render(<ColumnComposer onSend={onSend} />)

      expect(sendButton()).toBeDisabled()
      await user.type(input(), '   ')
      expect(sendButton()).toBeDisabled()
      await user.type(input(), 'hello')
      expect(sendButton()).toBeEnabled()
      await user.click(sendButton())
      expect(onSend).toHaveBeenCalledTimes(1)
      await user.type(input(), '{Shift>}{Enter}{/Shift}')
      expect(onSend).toHaveBeenCalledTimes(1)
      await user.type(input(), '{Enter}')
      expect(onSend).toHaveBeenCalledTimes(2)
    })

    it('shows Stop instead of Send while generating and keeps the textarea usable', async () => {
      const user = userEvent.setup()
      const onStop = vi.fn()
      render(<ColumnComposer isLoading onStopGenerating={onStop} />)

      expect(screen.queryByRole('button', { name: 'Send Message' })).toBeNull()
      expect(input()).toBeEnabled()
      await user.click(screen.getByRole('button', { name: 'Stop generating' }))
      expect(onStop).toHaveBeenCalledTimes(1)
    })

    it('offers a separate send for a private command next to Stop', async () => {
      const user = userEvent.setup()
      const onSend = vi.fn()
      render(
        <ColumnComposer isLoading sideCommandEnabled initialValue="/btw why?" onSend={onSend} />
      )

      const sideSend = shell().querySelector('[data-chat-side-command-btn]') as HTMLElement
      expect(sideSend).toHaveAccessibleName()
      expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
      await user.click(sideSend)
      expect(onSend).toHaveBeenCalledTimes(1)
    })

    it('compresses the context from the ring button with the mouse and the keyboard', async () => {
      const user = userEvent.setup()
      const onCompress = vi.fn()
      render(
        <ColumnComposer
          statusSlot={<span data-testid="context-ring" />}
          onCompressContext={onCompress}
        />
      )

      const compress = screen.getByRole('button', { name: 'Compress context' })
      expect(compress).toContainElement(screen.getByTestId('context-ring'))
      await user.click(compress)
      compress.focus()
      await user.keyboard('{Enter}')
      expect(onCompress).toHaveBeenCalledTimes(2)
    })

    it('keeps compaction while the stop covers other work, and blocks it while this conversation runs', () => {
      const view = render(
        <ColumnComposer
          isLoading
          conversationBusy={false}
          statusSlot={<span />}
          onCompressContext={vi.fn()}
        />
      )
      // A team lead whose members run: Stop is shown, the lead's own context can still be compressed.
      expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Compress context' })).toHaveAttribute(
        'aria-disabled',
        'false'
      )
      view.unmount()
      render(<ColumnComposer isLoading statusSlot={<span />} onCompressContext={vi.fn()} />)
      expect(screen.getByRole('button', { name: 'Compress context' })).toHaveAttribute(
        'aria-disabled',
        'true'
      )
    })

    it('disables the controls but still renders the shell without a conversation', () => {
      render(<ColumnComposer disabled />)
      expect(input()).toBeDisabled()
      expect(moreActions()).toBeDisabled()
      expect(sendButton()).toBeDisabled()
    })

    it('never shows the bound-tool help paragraph, also while a /tool command is being typed', () => {
      const tool = { name: 'lookup', description: 'Look something up' } as NonNullable<
        ComposerProps['toolHelpItems']
      >[number]
      const { unmount } = render(<ColumnComposer toolHelpItems={[tool]} />)
      expect(screen.queryByTestId('chat-composer-tool-help')).toBeNull()
      unmount()

      // The "/tool" row of the "/" list carries the hint; nothing is drawn above the shell.
      const column = render(<ColumnComposer toolHelpItems={[tool]} initialValue="/tool lo" />)
      expect(screen.queryByTestId('chat-composer-tool-help')).toBeNull()
      column.unmount()

      // The full-page chat keeps the paragraph.
      render(<ColumnComposer layout={undefined} toolHelpItems={[tool]} initialValue="/tool lo" />)
      expect(screen.getByTestId('chat-composer-tool-help')).toHaveTextContent('lookup')
    })

    it('keeps the full-page layout when no layout is given', () => {
      render(
        <ColumnComposer layout={undefined} modelSelectorSlot={<span>model-in-composer</span>} />
      )

      expect(screen.getByTestId('chat-composer-root')).not.toHaveAttribute('data-composer-layout')
      expect(screen.queryByTestId('chat-composer-shell')).toBeNull()
      expect(screen.getByTestId('chat-composer-action-bar')).toBeInTheDocument()
      expect(screen.getByText('model-in-composer')).toBeInTheDocument()
      expect(input()).toHaveAttribute('placeholder', '')
      fireEvent.focus(input())
      expect(screen.getByTestId('chat-composer-add-menu-button')).not.toHaveAttribute(
        'aria-haspopup'
      )
    })
  })

  describe('ChatComposer column chips', () => {
    const attachments: ComposerProps['pendingAttachments'] = [
      { type: 'image', url: 'file:///poster.png', fileName: 'poster.png' },
      {
        type: 'file',
        url: 'file:///a-very-long-quarterly-report-name.pdf',
        fileName: 'a-very-long-quarterly-report-name.pdf'
      },
      {
        type: 'file',
        url: 'file:///hidden.json',
        fileName: 'hidden.json',
        hiddenFromChatView: true
      },
      { type: 'video', url: 'blob:clip', fileName: 'clip.mp4' }
    ]

    it('shows nothing above the shell without attachments or a skill', () => {
      render(<ColumnComposer />)
      expect(screen.queryByTestId('chat-composer-attachments')).toBeNull()
    })

    it('puts image thumbnails and file chips in one row above the shell', async () => {
      const user = userEvent.setup()
      const onRemove = vi.fn()
      const onPreview = vi.fn()
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      render(
        <ColumnComposer
          pendingAttachments={attachments}
          uploadProgress={{ 3: 40 }}
          onRemoveAttachment={onRemove}
          onPreviewImage={onPreview}
        />
      )

      const row = screen.getByTestId('chat-composer-attachments')
      expect(screen.getByTestId('chat-composer-root').firstElementChild).toBe(row)
      expect(row.compareDocumentPosition(shell()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(shell()).not.toContainElement(row)
      // The image keeps its thumbnail, the visible files are chips, the hidden one is left out.
      expect(row.children).toHaveLength(3)
      const thumbnail = within(row).getByRole('img')
      await user.click(thumbnail)
      expect(onPreview).toHaveBeenCalledWith('file:///poster.png')

      const chips = within(row).getAllByTestId('chat-composer-file-chip')
      expect(chips.map((chip) => chip.textContent)).toEqual([
        'a-very-long-quarterly-report-name.pdf',
        'clip.mp4'
      ])
      expect(chips[0]).toHaveAttribute('title', 'a-very-long-quarterly-report-name.pdf')
      // An upload in progress shows a spinner in place of the file icon.
      expect(within(chips[1]).getByRole('progressbar')).toBeInTheDocument()
      expect(within(chips[0]).queryByRole('progressbar')).toBeNull()

      await user.click(
        within(chips[0]).getByRole('button', {
          name: 'Remove a-very-long-quarterly-report-name.pdf'
        })
      )
      expect(onRemove).toHaveBeenLastCalledWith(1)
      await user.click(within(chips[1]).getByRole('button', { name: 'Remove clip.mp4' }))
      expect(onRemove).toHaveBeenLastCalledWith(3)
      expect(revoke).toHaveBeenCalledWith('blob:clip')
      await user.click(within(row).getByRole('button', { name: 'Remove attachment' }))
      expect(onRemove).toHaveBeenLastCalledWith(0)
    })

    it('shows the selected skill as the first chip of that row instead of inside the textarea', async () => {
      const user = userEvent.setup()
      const onClear = vi.fn()
      render(
        <ColumnComposer
          selectedSkillName="Poster designer"
          onClearSkill={onClear}
          pendingAttachments={[attachments[1]]}
        />
      )

      const row = screen.getByTestId('chat-composer-attachments')
      const skill = screen.getByTestId('chat-composer-skill-chip')
      expect(row.firstElementChild).toBe(skill)
      expect(skill).toHaveTextContent('Poster designer')
      expect(skill).not.toHaveTextContent('[')
      expect(shell()).not.toHaveTextContent('Poster designer')
      await user.click(within(skill).getByRole('button', { name: 'Clear skill Poster designer' }))
      expect(onClear).toHaveBeenCalledTimes(1)
    })

    it('shows a lone skill chip without a height limit', () => {
      render(<ColumnComposer selectedSkillName="Poster designer" onClearSkill={vi.fn()} />)
      const row = screen.getByTestId('chat-composer-attachments')
      expect(row.children).toHaveLength(1)
      expect(getComputedStyle(row).maxHeight).toBe('')
      // A selected skill alone is not a draft: the shell stays idle.
      expect(shell()).not.toHaveAttribute('data-active')
    })
  })

  describe('ChatComposer column slash menu', () => {
    const commands = listComposerCommands({
      remote: false,
      canvasThread: true,
      scratchpad: true,
      boundTools: false,
      teamMember: false,
      kohakuTerrarium: false
    })
    const skills = [
      { id: 'skill-review', name: 'code-review', description: 'Review the working tree diff' },
      { id: 'skill-notes', name: 'release-notes', description: 'Draft release notes' }
    ]
    const openMenu = async (text = '/') => {
      const user = userEvent.setup()
      render(<ColumnComposer suggestionCommands={commands} suggestionSkills={skills} />)
      await user.click(input())
      await user.keyboard(text)
      return user
    }

    it('floats above the shell at the shell width with a themed raised surface', async () => {
      await openMenu()
      const menu = screen.getByRole('listbox', { name: 'Available commands and skills' })
      // Positioned against the wrapper that holds only the menu and the shell.
      expect(menu.parentElement).toBe(shell().parentElement)
      expect(getComputedStyle(menu.parentElement!).position).toBe('relative')
      const style = getComputedStyle(menu)
      expect(style.position).toBe('absolute')
      expect(style.left).toBe('0px')
      expect(style.right).toBe('0px')
      expect(style.bottom).toBe('calc(100% + 8px)')
      expect(style.borderRadius).toBe('12px')
      expect(style.maxHeight).toBe('min(320px, 45vh)')
      expect(style.overflowY).toBe('auto')
      expect(style.padding).toBe('')
      expect(style.display).not.toBe('grid')
      // The raised surface is derived from the theme's paper colour, not a fixed hex value.
      expect(style.backgroundColor).toMatch(/^color-mix\(in srgb, /)
    })

    it('heads the two groups with small uppercase labels', async () => {
      await openMenu()
      const headings = screen.getAllByTestId('chat-composer-suggestion-heading')
      expect(headings.map((heading) => heading.textContent)).toEqual(['Commands', 'Skills'])
      for (const heading of headings) {
        const style = getComputedStyle(heading)
        expect(style.fontSize).toBe('10px')
        expect(style.fontWeight).toBe('600')
        expect(style.textTransform).toBe('uppercase')
        expect(style.letterSpacing).toBe('0.025em')
        expect(style.padding).toBe('4px 12px')
        expect(heading).toHaveAttribute('aria-hidden', 'true')
      }
      expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-label'))).toEqual(
        ['Commands', 'Skills']
      )
    })

    it('draws each row as a name chip, a muted hint and a description that may wrap to two lines', async () => {
      await openMenu()
      const row = screen.getByRole('option', { name: /\/btw/ })
      const rowStyle = getComputedStyle(row)
      expect(rowStyle.display).toBe('flex')
      expect(rowStyle.padding).toBe('8px 12px')
      expect(rowStyle.gap).toBe('12px')

      const [nameGroup, description] = Array.from(row.children) as HTMLElement[]
      const [name, hint] = Array.from(nameGroup.children) as HTMLElement[]
      expect(name).toHaveTextContent(/^\/btw$/)
      expect(hint).toHaveTextContent('<question>')
      // The name keeps its own width: it is not a column shared with the widest row.
      expect(getComputedStyle(nameGroup).flexGrow).toBe('0')
      expect(getComputedStyle(nameGroup).flexShrink).toBe('0')
      expect(getComputedStyle(nameGroup).fontFamily).toContain('monospace')
      const nameStyle = getComputedStyle(name)
      expect(nameStyle.fontWeight).toBe('600')
      expect(nameStyle.padding).toBe('1px 4px')
      expect(nameStyle.borderRadius).toBe('4px')
      expect(rowStyle.fontSize).toBe('12px')

      expect(description).toHaveTextContent('Ask a private side question')
      expect(description).toHaveAttribute('title', description.textContent)
      const descriptionStyle = getComputedStyle(description)
      expect(descriptionStyle.whiteSpace).not.toBe('nowrap')
      expect(descriptionStyle.overflow).toBe('hidden')
      expect(
        description.style.webkitLineClamp || descriptionStyle.getPropertyValue('-webkit-line-clamp')
      ).toBe('2')
    })

    it('fills the selected row and colours its name, following the arrow keys', async () => {
      const user = await openMenu()
      const options = screen.getAllByRole('option')
      const nameOf = (option: HTMLElement) =>
        option.firstElementChild!.firstElementChild as HTMLElement
      const primary = getComputedStyle(nameOf(options[0])).color
      expect(options[0]).toHaveAttribute('aria-selected', 'true')
      expect(getComputedStyle(options[0]).backgroundColor).not.toBe('rgba(0, 0, 0, 0)')
      expect(getComputedStyle(options[1]).backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(getComputedStyle(nameOf(options[1])).color).not.toBe(primary)

      await user.keyboard('{ArrowDown}')
      expect(options[1]).toHaveAttribute('aria-selected', 'true')
      expect(getComputedStyle(nameOf(options[1])).color).toBe(primary)
      expect(getComputedStyle(options[0]).backgroundColor).toBe('rgba(0, 0, 0, 0)')
      expect(input()).toHaveAttribute('aria-activedescendant', options[1].id)
    })

    it('keeps the selected row in view, with its group heading for the first row of a group', async () => {
      const user = await openMenu()
      const menu = screen.getByRole('listbox')
      const options = screen.getAllByRole('option')
      const heading = screen.getAllByTestId('chat-composer-suggestion-heading')[1]
      const place = (element: HTMLElement, top: number, height: number) => {
        Object.defineProperty(element, 'offsetTop', { configurable: true, value: top })
        Object.defineProperty(element, 'offsetHeight', { configurable: true, value: height })
      }
      Object.defineProperty(menu, 'clientHeight', { configurable: true, value: 100 })
      // A 24px heading, the command rows, a 24px heading, the skill rows; every row is 36px.
      const skillsTop = 24 + commands.length * 36
      options.forEach((option, index) =>
        place(
          option,
          index < commands.length
            ? 24 + index * 36
            : skillsTop + 24 + (index - commands.length) * 36,
          36
        )
      )
      place(heading, skillsTop, 24)
      const firstSkill = options[commands.length]
      const last = options[options.length - 1]

      // The last row: its bottom edge meets the bottom of the menu, with no extra padding.
      await user.keyboard('{ArrowUp}')
      expect(last).toHaveAttribute('aria-selected', 'true')
      expect(menu.scrollTop).toBe(last.offsetTop + 36 - 100)
      // Up to the first skill while it is above the fold: its heading scrolls into view with it.
      menu.scrollTop = last.offsetTop
      await user.keyboard('{ArrowUp}')
      expect(firstSkill).toHaveAttribute('aria-selected', 'true')
      expect(menu.scrollTop).toBe(heading.offsetTop)
    })
  })
})

describe('workbench upload', () => {
  type ComposerProps = ComponentProps<typeof ChatComposer>

  function ColumnComposer(overrides: Partial<ComposerProps>) {
    const [value, setValue] = useState('')
    const inputRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null)
    return (
      <ThemeProvider theme={theme}>
        <ChatComposer
          layout="column"
          inputValue={value}
          onInputChange={setValue}
          onSend={vi.fn()}
          onUploadFile={vi.fn()}
          pendingAttachments={[]}
          uploadProgress={{}}
          onRemoveAttachment={vi.fn()}
          isLoading={false}
          onStopGenerating={vi.fn()}
          disabled={false}
          composerInputRef={inputRef}
          onPreviewImage={vi.fn()}
          {...overrides}
        />
      </ThemeProvider>
    )
  }

  const ADD_FILE = enLocale.chat.add_file
  const shell = () => screen.getByTestId('chat-composer-shell')
  const uploadButton = () => screen.getByTestId('chat-composer-upload-button')

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('ChatComposer workbench upload button', () => {
    it('renders one paperclip upload button first in the shell, named by chat.add_file', () => {
      render(<ColumnComposer workbench />)

      const button = uploadButton()
      expect(shell()).toContainElement(button)
      expect(button.tagName).toBe('BUTTON')
      expect(button).toHaveAttribute('aria-label', ADD_FILE)
      expect(button).toHaveAttribute('title', ADD_FILE)
      expect(within(shell()).getByRole('button', { name: ADD_FILE })).toBe(button)
      expect(within(button).getByTestId('AttachFileOutlinedIcon')).toBeInTheDocument()
      expect(screen.getAllByTestId('chat-composer-upload-button')).toHaveLength(1)

      // Right after the (here absent) image action: first in the row, before the textarea.
      expect(shell().firstElementChild).toBe(button)
      expect(
        button.compareDocumentPosition(screen.getByTestId('chat-composer-input')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
    })

    it('calls onUploadFile once per click and opens no menu', () => {
      const onUploadFile = vi.fn()
      render(<ColumnComposer workbench onUploadFile={onUploadFile} />)

      fireEvent.click(uploadButton())
      expect(onUploadFile).toHaveBeenCalledTimes(1)
      fireEvent.click(uploadButton())
      expect(onUploadFile).toHaveBeenCalledTimes(2)
      expect(screen.queryByRole('menu')).toBeNull()
    })

    it('the image button calls onUploadImage directly and opens no dialog', () => {
      const onUploadImage = vi.fn()
      const onUploadFile = vi.fn()
      render(<ColumnComposer workbench onUploadImage={onUploadImage} onUploadFile={onUploadFile} />)

      fireEvent.click(screen.getByTestId('chat-composer-image-button'))
      expect(onUploadImage).toHaveBeenCalledTimes(1)
      expect(onUploadFile).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).toBeNull()
    })

    it('shows no image button without onUploadImage, and a disabled one while disabled', () => {
      const { rerender } = render(<ColumnComposer workbench />)
      expect(screen.queryByTestId('chat-composer-image-button')).toBeNull()

      const onUploadImage = vi.fn()
      rerender(<ColumnComposer workbench disabled onUploadImage={onUploadImage} />)
      expect(screen.getByTestId('chat-composer-image-button')).toBeDisabled()
      fireEvent.click(screen.getByTestId('chat-composer-image-button'))
      expect(onUploadImage).not.toHaveBeenCalled()
    })

    it('keeps the workbench invariant: no add menu and nothing with aria-haspopup="menu"', () => {
      render(<ColumnComposer workbench />)

      expect(screen.queryByTestId('chat-composer-add-menu-button')).toBeNull()
      expect(shell().querySelector('[aria-haspopup="menu"]')).toBeNull()
      expect(uploadButton()).not.toHaveAttribute('aria-haspopup')
      expect(uploadButton()).not.toHaveAttribute('aria-expanded')
    })

    it('is disabled while the composer is disabled', () => {
      const onUploadFile = vi.fn()
      render(<ColumnComposer workbench disabled onUploadFile={onUploadFile} />)

      expect(uploadButton()).toBeDisabled()
      fireEvent.click(uploadButton())
      expect(onUploadFile).not.toHaveBeenCalled()
    })

    it('is disabled while the composer is not active', () => {
      const onUploadFile = vi.fn()
      render(<ColumnComposer workbench active={false} onUploadFile={onUploadFile} />)

      expect(uploadButton()).toBeDisabled()
      fireEvent.click(uploadButton())
      expect(onUploadFile).not.toHaveBeenCalled()
    })

    it('is enabled again once the composer becomes active and enabled', () => {
      const { rerender } = render(<ColumnComposer workbench active={false} disabled />)
      expect(uploadButton()).toBeDisabled()
      rerender(<ColumnComposer workbench />)
      expect(uploadButton()).toBeEnabled()
    })

    it('uses the 32px column control size', () => {
      render(<ColumnComposer workbench />)
      const style = getComputedStyle(uploadButton())
      expect(style.width).toBe('32px')
      expect(style.height).toBe('32px')
    })
  })

  describe('ChatComposer column without workbench', () => {
    it('renders no upload button and keeps the "+" add menu button', () => {
      render(<ColumnComposer />)

      expect(screen.queryByTestId('chat-composer-upload-button')).toBeNull()
      const addMenu = screen.getByTestId('chat-composer-add-menu-button')
      expect(shell()).toContainElement(addMenu)
      expect(addMenu).toHaveAttribute('aria-haspopup', 'menu')
      expect(shell().firstElementChild).toBe(addMenu)
    })

    it('omits the upload button for an explicit workbench={false} too', () => {
      render(<ColumnComposer workbench={false} />)

      expect(screen.queryByTestId('chat-composer-upload-button')).toBeNull()
      expect(screen.getByTestId('chat-composer-add-menu-button')).toBeInTheDocument()
    })

    it('still reaches onUploadFile through the add menu, not a separate button', () => {
      const onUploadFile = vi.fn()
      render(<ColumnComposer onUploadFile={onUploadFile} />)

      fireEvent.click(screen.getByTestId('chat-composer-add-menu-button'))
      expect(onUploadFile).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('menuitem', { name: ADD_FILE }))
      expect(onUploadFile).toHaveBeenCalledTimes(1)
    })
  })

  describe('ChatComposer default (non-column) layout', () => {
    it('never renders the workbench upload button', () => {
      render(
        <ThemeProvider theme={theme}>
          <ChatComposer
            inputValue=""
            onInputChange={vi.fn()}
            onSend={vi.fn()}
            onUploadFile={vi.fn()}
            pendingAttachments={[]}
            uploadProgress={{}}
            onRemoveAttachment={vi.fn()}
            isLoading={false}
            onStopGenerating={vi.fn()}
            disabled={false}
            composerInputRef={{ current: null }}
            onPreviewImage={vi.fn()}
            workbench
          />
        </ThemeProvider>
      )
      expect(screen.queryByTestId('chat-composer-upload-button')).toBeNull()
    })
  })
})
