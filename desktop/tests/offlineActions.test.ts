import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTION_PERMISSIONS } from '../src/services/actionPermissions'
import { answerOfflineAction, matchOfflineAction } from '../src/services/offlineActions'
import { useActionLogStore } from '../src/state/actionLogStore'
import { DEFAULT_PERMISSIONS, useSettingsStore } from '../src/state/settingsStore'

/**
 * The phrase table used when the model cannot be reached. Two things to pin:
 * it recognises the plain ways of asking for an allowlisted action, and it
 * recognises nothing else — a wrong guess here presses a real key or shuts a
 * real PC down, with no model to have a second opinion.
 */

describe('matchOfflineAction — what it accepts', () => {
  const up = { name: 'set_volume', args: { direction: 'up' } }
  const down = { name: 'set_volume', args: { direction: 'down' } }
  const mute = { name: 'set_volume', args: { direction: 'mute' } }
  const power = (mode: string) => ({ name: 'power', args: { mode } })
  const folder = (root: string) => ({ name: 'open_folder', args: { root } })

  it.each<[string, { name: string; args: Record<string, unknown> }]>([
    ['turn the volume up', up],
    ['Turn the volume up, please.', up],
    ['turn up the volume', up],
    ['turn it up', up],
    ['turn it up a bit', up],
    ['volume up', up],
    ['raise the volume', up],
    ['increase the sound', up],
    ['louder', up],
    ['make it louder', up],
    ['a bit louder', up],
    ['turn the volume down', down],
    ['turn down the volume', down],
    ['turn it down a little', down],
    ['volume down', down],
    ['lower the volume', down],
    ['quieter', down],
    ['make it a little quieter', down],
    ['mute', mute],
    ['mute it', mute],
    ['mute the sound', mute],
    ['mute my computer', mute],
    ['unmute', mute],
    ['silence the speakers', mute],
    ['lock my pc', { name: 'lock_workstation', args: {} }],
    ['lock the computer', { name: 'lock_workstation', args: {} }],
    ['Lock the screen now', { name: 'lock_workstation', args: {} }],
    ['show the desktop', { name: 'show_desktop', args: {} }],
    ['show me my desktop', { name: 'show_desktop', args: {} }],
    ['minimize everything', { name: 'show_desktop', args: {} }],
    ['minimise all windows', { name: 'show_desktop', args: {} }],
    ['close this', { name: 'close_current', args: {} }],
    ['close this window', { name: 'close_current', args: {} }],
    ['close the current app', { name: 'close_current', args: {} }],
    ['put my computer to sleep', power('sleep')],
    ['sleep the pc', power('sleep')],
    ['restart my computer', power('restart')],
    ['reboot the laptop', power('restart')],
    ['shut down my computer', power('shutdown')],
    ['shutdown the pc', power('shutdown')],
    ['turn off the computer', power('shutdown')],
    ['shut the computer down', power('shutdown')],
    ['clean up my temp files', { name: 'clean_temp', args: {} }],
    ['delete the temporary files', { name: 'clean_temp', args: {} }],
    ['empty the recycle bin', { name: 'empty_recycle_bin', args: {} }],
    ['empty my trash', { name: 'empty_recycle_bin', args: {} }],
    ['open my downloads folder', folder('downloads')],
    ['open downloads', folder('downloads')],
    ['open the documents folder', folder('documents')],
    ['show me my pictures folder', folder('pictures')],
    ['open my photos', folder('pictures')],
    ['open the docs folder', folder('documents')],
    ['open the file called budget 2026', { name: 'open_file', args: { query: 'budget 2026' } }],
    ['find my file named resume', { name: 'open_file', args: { query: 'resume' } }],
    ['show my resume in explorer', { name: 'reveal_in_explorer', args: { query: 'resume' } }],
    ['reveal the tax return in file explorer', { name: 'reveal_in_explorer', args: { query: 'tax return' } }],
    ['switch to chrome', { name: 'focus_window', args: { name: 'chrome' } }],
    ['switch back to my spreadsheet window', { name: 'focus_window', args: { name: 'spreadsheet' } }],
  ])('%j', (utterance, expected) => {
    expect(matchOfflineAction(utterance)).toEqual(expected)
  })

  it('keeps a fact to remember in the words it was said in', () => {
    expect(matchOfflineAction("Remember that my sister's name is Priya.")).toEqual({
      name: 'remember', args: { fact: "my sister's name is Priya" },
    })
    expect(matchOfflineAction('hey, please remember that the Wi-Fi password is on the fridge')).toEqual({
      name: 'remember', args: { fact: 'the Wi-Fi password is on the fridge' },
    })
    // Nothing worth remembering was said.
    expect(matchOfflineAction('remember that')).toBeNull()
    expect(matchOfflineAction('remember that a')).toBeNull()
    expect((matchOfflineAction(`remember that ${'x'.repeat(900)}`)?.args.fact as string).length).toBe(300)
  })
})

describe('matchOfflineAction — what it refuses', () => {
  it.each([
    // questions that merely mention the thing
    'how do I turn the volume up on my TV',
    'why is the volume so low',
    'what is the volume',
    'is my computer locked',
    'should I shut down my computer at night',
    'how do I restart my computer in safe mode',
    'what happens if I empty the recycle bin',
    'do you remember that song from the nineties',
    // the same words with more attached — only the model can untangle these
    'turn the volume up and open spotify',
    'shut down my computer in ten minutes',
    'restart my computer after the update finishes',
    'lock my pc when I leave',
    'mute the meeting',
    'close the door',
    'close everything',
    'open the door',
    'open my email',
    'show me my desktop wallpaper options',
    'switch on the lights',
    "don't shut down my computer",
    'never mind, do not restart the pc',
    // things that need the network or the model, deliberately left out
    'share my screen',
    'look at my screen',
    'what is on my screen',
    'run my tests',
    'read my active file',
    'take a screenshot and describe it',
    // nothing at all
    '',
    '   ',
    'um',
    'please',
  ])('%j', (utterance) => {
    expect(matchOfflineAction(utterance)).toBeNull()
  })

  it('proposes nothing outside the allowlist the model itself is held to', () => {
    const everything = [
      'turn it up', 'quieter', 'mute', 'lock my pc', 'show the desktop', 'close this', 'sleep the pc', 'restart my computer',
      'shut down my computer', 'clean up my temp files', 'empty the recycle bin', 'open downloads', 'open the file called x',
      'show x in explorer', 'switch to chrome', 'remember that I like tea',
    ]
    const names = new Set(everything.map((utterance) => matchOfflineAction(utterance)?.name))
    for (const name of names) expect(Object.keys(ACTION_PERMISSIONS)).toContain(name)
    // Not reachable without the network, or without a model to compose the request.
    for (const excluded of ['screen_share', 'look_at_screen', 'take_screenshot', 'read_file', 'write_file', 'run_tests']) {
      expect(names).not.toContain(excluded)
    }
  })
})

describe('answerOfflineAction — the gates are the same ones', () => {
  const volume = vi.fn()
  const power = vi.fn()

  beforeEach(() => {
    volume.mockReset().mockResolvedValue(true)
    power.mockReset().mockResolvedValue(true)
    vi.stubGlobal('window', { senti: { volume, power, hudShow: vi.fn() } })
    useActionLogStore.setState({ entries: [] })
    useSettingsStore.setState({ confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
  })
  afterEach(() => {
    useSettingsStore.setState({ confirmActions: false, permissions: { ...DEFAULT_PERMISSIONS } })
    vi.unstubAllGlobals()
  })

  it('does the thing and says what happened', async () => {
    expect(await answerOfflineAction('turn it up')).toEqual({ text: 'Turning it up.', audio: null, action: null })
    expect(volume).toHaveBeenCalledWith('up')
    expect(useActionLogStore.getState().entries[0]).toMatchObject({ action: 'set_volume', status: 'executed', source: 'voice' })
  })

  it('returns null — and does nothing — for anything it does not recognise', async () => {
    expect(await answerOfflineAction('what should I have for dinner')).toBeNull()
    expect(volume).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries).toEqual([])
  })

  it('is refused by a permission that is switched off', async () => {
    useSettingsStore.setState({ permissions: { ...DEFAULT_PERMISSIONS, systemControl: false } })
    expect((await answerOfflineAction('shut down my computer'))?.text).toBe(
      "I'm not allowed to power off or restart your PC. You can turn that on in Settings."
    )
    expect(power).not.toHaveBeenCalled()
    expect(useActionLogStore.getState().entries[0]).toMatchObject({ status: 'rejected', reason: 'permission-denied' })
  })

  it('waits for the confirmation prompt when confirmations are on', async () => {
    const { useActionConfirmStore } = await import('../src/state/actionConfirmStore')
    useSettingsStore.setState({ confirmActions: true })

    const answer = answerOfflineAction('shut down my computer')
    await Promise.resolve()
    expect(useActionConfirmStore.getState().pending).toMatchObject({ action: 'power', target: 'shutdown' })
    expect(power).not.toHaveBeenCalled()

    useActionConfirmStore.getState().denyCurrent(useActionConfirmStore.getState().pending!.id)
    expect((await answer)?.text).toBe('Cancelled — I did not run that action.')
    expect(power).not.toHaveBeenCalled()
  })

  it('says so when the action itself fails', async () => {
    volume.mockResolvedValue(false)
    expect((await answerOfflineAction('mute'))?.text).toBe("I couldn't change the volume.")
    volume.mockRejectedValue(new Error('IPC closed'))
    expect((await answerOfflineAction('mute'))?.text).toBe("That didn't work just now.")
  })
})
