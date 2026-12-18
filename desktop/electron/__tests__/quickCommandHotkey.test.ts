import { expect, it, vi } from 'vitest'
import { createQuickCommandHotkey } from '../quickCommandHotkey'

/**
 * The quick-command hotkey is the only global shortcut the user can switch
 * off, so the two failures that matter are: staying registered after it is
 * switched off, and claiming to work when another program owns the keys.
 */

const setup = (registerResult = true) => {
  const register = vi.fn((_accelerator: string, _onPressed: () => void) => registerResult)
  const unregister = vi.fn()
  const onPressed = vi.fn()
  let handler: (() => void) | null = null
  register.mockImplementation((_accelerator, callback) => {
    handler = callback
    return registerResult
  })
  const hotkey = createQuickCommandHotkey({
    accelerator: 'CommandOrControl+Shift+Period',
    register,
    unregister,
    onPressed,
  })
  const press = () => handler?.()
  return { hotkey, register, unregister, onPressed, press }
}

it('registers once, forwards each press, and releases when switched off', () => {
  const { hotkey, register, unregister, onPressed, press } = setup()

  expect(hotkey.enable(true)).toBe(true)
  expect(hotkey.isEnabled()).toBe(true)
  // Switching it on again is not a second registration.
  expect(hotkey.enable(true)).toBe(true)
  expect(register).toHaveBeenCalledTimes(1)
  expect(register.mock.calls[0][0]).toBe('CommandOrControl+Shift+Period')

  press()
  press()
  expect(onPressed).toHaveBeenCalledTimes(2)

  expect(hotkey.enable(false)).toBe(true)
  expect(unregister).toHaveBeenCalledTimes(1)
  expect(unregister).toHaveBeenCalledWith('CommandOrControl+Shift+Period')
  expect(hotkey.isEnabled()).toBe(false)

  // And back on again afterwards.
  expect(hotkey.enable(true)).toBe(true)
  expect(register).toHaveBeenCalledTimes(2)
})

it('says so, instead of pretending, when another program owns the combination', () => {
  const { hotkey, register, unregister, onPressed } = setup(false)

  expect(hotkey.enable(true)).toBe(false)
  expect(hotkey.isEnabled()).toBe(false)
  // Releasing something that was never taken touches nothing.
  expect(hotkey.enable(false)).toBe(true)
  expect(unregister).not.toHaveBeenCalled()
  expect(onPressed).not.toHaveBeenCalled()
})

it('survives a register call that throws, and never presses anything after it', () => {
  const onPressed = vi.fn()
  const unregister = vi.fn()
  const hotkey = createQuickCommandHotkey({
    accelerator: 'X',
    register: () => { throw new Error('accelerator invalid') },
    unregister,
    onPressed,
  })
  expect(hotkey.enable(true)).toBe(false)
  expect(hotkey.isEnabled()).toBe(false)
  expect(onPressed).not.toHaveBeenCalled()
})
