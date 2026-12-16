// @vitest-environment jsdom
/**
 * Reading a document by dropping it on the Control Center or choosing it with
 * the native picker. The drop supplies only a path — the same per-file consent
 * stands in front of the read as for a spoken request, and a refusal is shown
 * in words, never a crash.
 */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import DocumentReaderPanel from '../src/components/common/DocumentReaderPanel'
import { useActionConfirmStore } from '../src/state/actionConfirmStore'
import { useActionLogStore } from '../src/state/actionLogStore'
import { useDocumentContextStore } from '../src/state/documentContextStore'
import { useSettingsStore } from '../src/state/settingsStore'
import { resetDocumentFollowUp } from '../src/services/documentContext'
import type { DocumentReadResult } from '../../shared/documentTypes'

const { ask, documentRead, documentPick, documentPathForFile } = vi.hoisted(() => ({
  ask: vi.fn(), documentRead: vi.fn(), documentPick: vi.fn(), documentPathForFile: vi.fn(),
}))
vi.mock('../src/services/assistantService', () => ({ askSenti: ask }))
vi.mock('../src/services/greetingService', () => ({ deviceLang: () => 'en' }))

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const docText = 'The lease ends on 30 June 2027.'
const okResult: DocumentReadResult = {
  ok: true, name: 'report.pdf', kind: 'pdf', root: 'documents', relPath: 'report.pdf',
  bytes: 40_000, chars: docText.length, text: docText, chunk: 1, chunks: 1, truncated: false,
}

let container: HTMLDivElement
let root: Root

const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) }) }
const pending = () => useActionConfirmStore.getState().pending
const approve = async () => { await act(async () => { useActionConfirmStore.getState().approveCurrent(pending()!.id) }); await flush() }
const deny = async () => { await act(async () => { useActionConfirmStore.getState().denyCurrent(pending()!.id) }); await flush() }
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`)

async function drop(name = 'report.pdf') {
  const zone = byId('document-dropzone')!
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { files: [new File(['bytes'], name)] } })
  await act(async () => { zone.dispatchEvent(event) })
  await flush()
}

beforeEach(async () => {
  vi.clearAllMocks()
  documentRead.mockResolvedValue(okResult)
  documentPick.mockResolvedValue({ ok: true, path: 'C:\\Users\\me\\Documents\\report.pdf' })
  documentPathForFile.mockReturnValue('C:\\Users\\me\\Documents\\report.pdf')
  ask.mockResolvedValue({ text: 'It ends in June 2027.', audio: null })
  vi.stubGlobal('window', Object.assign(window, { senti: { documentRead, documentPick, documentPathForFile } }))
  useSettingsStore.setState({ confirmActions: false })
  useActionLogStore.setState({ entries: [] })
  useDocumentContextStore.setState({ history: [] })
  resetDocumentFollowUp()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => { root.render(<DocumentReaderPanel />) })
})

afterEach(async () => {
  await act(async () => { root.unmount() })
  container.remove()
  useActionConfirmStore.getState().resetConfirmations()
  resetDocumentFollowUp()
  vi.unstubAllGlobals()
})

it('shows the drop zone, the picker and an empty history', () => {
  expect(byId('document-dropzone')).not.toBeNull()
  expect(byId('document-choose')).not.toBeNull()
  expect(byId('document-question')).not.toBeNull()
  expect(byId('document-history-empty')).not.toBeNull()
  expect(documentRead).not.toHaveBeenCalled()
})

it('reads a dropped file only after approval, then shows the answer and the history', async () => {
  await drop()

  expect(pending()?.action).toBe('read_document')
  expect(documentRead).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  await approve()

  expect(documentPathForFile).toHaveBeenCalled()
  expect(documentRead).toHaveBeenCalledWith({ droppedPath: 'C:\\Users\\me\\Documents\\report.pdf' })
  // The question travels with the capped text, as its own field.
  const ctx = ask.mock.lastCall?.[9]
  expect(ctx).toMatchObject({ name: 'report.pdf', text: docText })
  expect(byId('document-answer')?.textContent).toContain('It ends in June 2027.')
  expect(byId('document-read')?.textContent).toContain('you dropped it here')
  expect(byId('document-preview')?.textContent).toContain(docText)
})

it('reads nothing when the dropped file is not approved, and says so', async () => {
  await drop()
  await deny()

  expect(documentRead).not.toHaveBeenCalled()
  expect(ask).not.toHaveBeenCalled()
  expect(byId('document-error')?.textContent).toContain("I didn't read the file or send anything from it.")
  expect(byId('document-read')?.textContent).toContain('Not approved')
})

it('reads a picked file through the same gate', async () => {
  await act(async () => { byId('document-choose')!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  await flush()

  expect(documentPick).toHaveBeenCalled()
  expect(pending()?.action).toBe('read_document')
  expect(documentRead).not.toHaveBeenCalled()
  await approve()

  expect(documentRead).toHaveBeenCalledWith({ droppedPath: 'C:\\Users\\me\\Documents\\report.pdf' })
  expect(byId('document-answer')?.textContent).toContain('It ends in June 2027.')
  expect(byId('document-read')?.textContent).toContain('you chose it')
})

it('says so when a drop carries no usable path, without reading anything', async () => {
  documentPathForFile.mockReturnValue('')
  await drop()

  expect(pending()).toBeNull()
  expect(documentRead).not.toHaveBeenCalled()
  expect(byId('document-error')?.textContent).toContain("couldn't get a path")
})

it('shows a plain refusal for a file that cannot be read', async () => {
  documentRead.mockResolvedValue({ ok: false, error: 'corrupt', name: 'report.pdf' })
  await drop()
  await approve()

  expect(ask).not.toHaveBeenCalled()
  expect(byId('document-error')?.textContent).toContain('looks damaged')
  expect(byId('document-answer')).toBeNull()
})

it('asks the question that was typed, not a canned one', async () => {
  const input = byId('document-question') as HTMLInputElement
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'What is the deposit?')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await drop()
  await approve()

  expect(ask.mock.lastCall?.[0]).toEqual([{ role: 'user', content: 'What is the deposit?' }])
})

it('announces reading progress and the answer in one persistent live region', async () => {
  const live = () => byId('document-live-status')
  const region = live()
  expect(region).not.toBeNull()
  expect(region!.getAttribute('role')).toBe('status')
  expect(region!.getAttribute('aria-live')).toBe('polite')
  expect(region!.textContent).toBe('')

  await drop()
  // Same node, new text: working → answered is announced, not dropped silently.
  expect(live()).toBe(region)
  expect(region!.textContent).toContain('Waiting for your approval')

  await approve()
  expect(live()).toBe(region)
  expect(region!.textContent).toContain('It ends in June 2027.')
})