import fs from 'node:fs'
import path from 'node:path'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ClipboardHistoryList, outcomeLine } from '../src/components/common/ClipboardContextHistory'
import { CLIPBOARD_HISTORY_LIMIT, useClipboardContextStore, type ClipboardUseEntry } from '../src/state/clipboardContextStore'

/**
 * The visible half of the clipboard feature: the user can see what was read
 * and a preview of what was prepared, without assuming it reached the model.
 */

const at = Date.parse('2026-12-09T14:30:00Z')

const used: ClipboardUseEntry = {
  id: 'read-1',
  ts: at,
  status: 'executed',
  reference: 'copy',
  request: 'what did I just copy',
  outcome: 'prepared',
  chars: 412,
  truncated: false,
  preview: 'TypeError: cannot read properties of undefined at handler',
}

const cut: ClipboardUseEntry = {
  id: 'read-2',
  ts: at + 1000,
  status: 'executed',
  reference: 'this',
  request: 'explain this',
  outcome: 'prepared',
  chars: 120_000,
  truncated: true,
  preview: 'const veryLongThing = 1',
}

const refused: ClipboardUseEntry = {
  id: 'read-3',
  ts: at + 2000,
  status: 'failed',
  reference: 'clipboard',
  request: 'read my clipboard',
  outcome: 'image',
  chars: 0,
  truncated: false,
  preview: '',
}

const render = (history: ClipboardUseEntry[], onClear = () => {}) =>
  renderToStaticMarkup(<ClipboardHistoryList history={history} onClear={onClear} />)

describe('Settings — Clipboard used for answers', () => {
  it('says plainly that nothing is read in the background', () => {
    const html = render([])
    expect(html).toContain('Clipboard used for answers')
    expect(html).toContain('never reads your clipboard in the background')
    expect(html).toContain('no timer, no polling')
    expect(html).toContain('first 4000 characters at most')
    expect(html).toContain('data-testid="clipboard-history-empty"')
    expect(html).not.toContain('data-testid="clipboard-read"')
  })

  it('shows the request and a preview of the prepared text without claiming delivery', () => {
    const html = render([used])
    expect(html).toContain('data-testid="clipboard-read"')
    expect(html).toContain('Because you asked what you had copied')
    expect(html).toContain('You said: what did I just copy')
    expect(html).toContain('412 characters prepared')
    expect(html).not.toContain('412 characters sent')
    expect(html).toContain('data-testid="clipboard-preview"')
    expect(html).toContain('TypeError: cannot read properties of undefined at handler')
    expect(html).toContain('14:30')
  })

  it('says when the prepared text was cut down', () => {
    expect(outcomeLine(cut)).toBe('Prepared the first 4000 of 120000 characters')
    const html = render([cut])
    expect(html).toContain('Prepared the first 4000 of 120000 characters')
    expect(html).toContain('you asked about “this”')
  })

  it('shows the refusals too, with nothing shown as sent', () => {
    const html = render([refused])
    expect(html).toContain('Because you named the clipboard')
    expect(html).toContain('An image — only text can be used, nothing was sent')
    expect(html).toContain('read my clipboard')
    expect(html).not.toContain('data-testid="clipboard-preview"')
  })

  it('lists newest first and offers a clear that does nothing when empty', () => {
    const html = render([used, cut, refused])
    const order = [...html.matchAll(/data-testid="clipboard-read"/g)].map((m) => m.index)
    expect(order).toHaveLength(3)
    expect(order[0]).toBeLessThan(order[1])
    expect(order[1]).toBeLessThan(order[2])

    const onClear = vi.fn()
    renderToStaticMarkup(<ClipboardHistoryList history={[]} onClear={onClear} />)
    renderToStaticMarkup(<ClipboardHistoryList history={[used]} onClear={onClear} />)
    expect(onClear).not.toHaveBeenCalled()
    expect(html).toContain('aria-label="Forget what the clipboard held"')
    expect(render([])).toContain('disabled=""')
  })

  it('keeps only a bounded number of reads in memory', () => {
    const { push, clear } = useClipboardContextStore.getState()
    clear()
    const total = CLIPBOARD_HISTORY_LIMIT + 5
    for (let i = 0; i < total; i++) push({ ...used, id: `read-${i}`, ts: at + i, request: `request ${i}` })

    const { history } = useClipboardContextStore.getState()
    expect(history).toHaveLength(CLIPBOARD_HISTORY_LIMIT)
    // Oldest fall off the top; the newest is always still here.
    expect(history[0].request).toBe(`request ${total - CLIPBOARD_HISTORY_LIMIT}`)
    expect(history[history.length - 1].request).toBe(`request ${total - 1}`)

    clear()
    expect(useClipboardContextStore.getState().history).toEqual([])
  })

  it('is part of the Settings panel', () => {
    const panel = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'components', 'common', 'SettingsPanel.tsx'),
      'utf8'
    )
    expect(panel).toContain("import ClipboardContextHistory from './ClipboardContextHistory'")
    expect(panel).toContain('<ClipboardContextHistory />')
  })
})