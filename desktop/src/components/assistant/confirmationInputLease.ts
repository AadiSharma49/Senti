type InputGateBridge = Pick<Window['senti'],
  'beginActionConfirmationInput' | 'isActionConfirmationInputHeld' | 'endActionConfirmationInput'>

/** Each mounted prompt has its own lease, even if its effect is restarted. */
export function holdConfirmationInput(bridge: InputGateBridge | undefined, id: string) {
  let active = true
  let held = false
  const ready = (async () => {
    try { held = await bridge?.beginActionConfirmationInput(id) === true && active }
    catch { held = false }
    return held
  })()

  return {
    ready,
    canApprove: () => {
      try { return active && held && bridge?.isActionConfirmationInputHeld(id) === true }
      catch { return false }
    },
    release: () => {
      if (!active) return
      active = false
      // Release this exact lease on dismissal, even if its drain hasn't replied.
      try { void bridge?.endActionConfirmationInput(id).catch(() => {}) }
      catch { /* main also clears leases when the document goes away */ }
    },
  }
}
