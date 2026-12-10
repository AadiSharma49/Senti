import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  CHAT_RESPONSE_BUDGET_MS,
  LLM_BUDGET_MS,
  LLM_CALL_TIMEOUT_MS,
  MIN_USEFUL_MS,
  TTS_TIMEOUT_MS,
  callBudget,
  callSignal,
  deadlineIn,
} from '../deadline.ts'

describe('model-call deadlines', () => {
  it('gives a call its own cap while the shared budget has room', () => {
    const now = 1_000_000
    assert.equal(callBudget(deadlineIn(LLM_BUDGET_MS, now), LLM_CALL_TIMEOUT_MS, now), LLM_CALL_TIMEOUT_MS)
    // No shared budget at all still means a bounded call, never an open-ended one.
    assert.equal(callBudget(undefined, LLM_CALL_TIMEOUT_MS, now), LLM_CALL_TIMEOUT_MS)
  })

  it('shrinks later calls to what is left, so a fallback chain cannot outlast the budget', () => {
    const start = 1_000_000
    const deadline = deadlineIn(LLM_BUDGET_MS, start)
    // The first model hung for its whole cap; the next one only gets the remainder.
    const afterFirst = start + LLM_CALL_TIMEOUT_MS
    assert.equal(callBudget(deadline, LLM_CALL_TIMEOUT_MS, afterFirst), LLM_BUDGET_MS - LLM_CALL_TIMEOUT_MS)

    // Walk a chain of calls that all hang: the total never exceeds the budget.
    let now = start
    let calls = 0
    for (;;) {
      const ms = callBudget(deadline, LLM_CALL_TIMEOUT_MS, now)
      if (ms === null) break
      now += ms
      calls++
      assert.ok(calls < 20, 'the chain must terminate')
    }
    assert.ok(now - start <= LLM_BUDGET_MS)
    assert.ok(calls >= 1)
  })

  it('refuses to start a call once the budget is spent or nearly spent', () => {
    const now = 1_000_000
    assert.equal(callBudget(now, LLM_CALL_TIMEOUT_MS, now), null)
    assert.equal(callBudget(now - 5, LLM_CALL_TIMEOUT_MS, now), null)
    assert.equal(callBudget(now + MIN_USEFUL_MS - 1, LLM_CALL_TIMEOUT_MS, now), null)
    assert.equal(callBudget(now + MIN_USEFUL_MS, LLM_CALL_TIMEOUT_MS, now), MIN_USEFUL_MS)
    assert.equal(callBudget(Number.NaN, LLM_CALL_TIMEOUT_MS, now), null)
    assert.equal(callSignal(now, LLM_CALL_TIMEOUT_MS, now), null)
  })

  it('hands back a signal that actually aborts a stalled call', async () => {
    const now = Date.now()
    const signal = callSignal(now + MIN_USEFUL_MS, LLM_CALL_TIMEOUT_MS, now)
    assert.ok(signal instanceof AbortSignal)
    assert.equal(signal.aborted, false)
    const stalled = new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    await assert.rejects(stalled, { name: 'TimeoutError' })
  })

  it('leaves the desktop time to hear the answer: models, then voice, inside its 25 s wait', () => {
    assert.ok(LLM_CALL_TIMEOUT_MS < LLM_BUDGET_MS)
    assert.ok(LLM_BUDGET_MS < CHAT_RESPONSE_BUDGET_MS)
    assert.ok(CHAT_RESPONSE_BUDGET_MS < 25_000)
    assert.ok(TTS_TIMEOUT_MS <= CHAT_RESPONSE_BUDGET_MS)
  })
})
