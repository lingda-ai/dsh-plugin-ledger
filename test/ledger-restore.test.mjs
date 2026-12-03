import assert from 'node:assert/strict'
import test from 'node:test'

import { LedgerStore } from '../lib/store.js'

function store() {
  return new LedgerStore({ capacity: 20, traceCapacity: 5, traceEnabled: false, maxSessions: 8 })
}

function entry(amount, { input = 1000, output = 200 } = {}) {
  return {
    kind: 'model',
    turn: 1,
    step: 1,
    at: Date.now(),
    usage: { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, complete: true },
    cost: {
      kind: 'known',
      amount,
      currency: 'CNY',
      parts: { input: amount, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
  }
}

// 宿主重启后最危险的事：拿"重启后这一轮"覆盖"本会话至今"。
// 恢复基线 + 新条目必须相加，而不是取代。

test('恢复上一进程快照后，新条目在原基线上累加', () => {
  const s = store()
  const ok = s.restore('sid-1', {
    sessionId: 'sid-1',
    totals: {
      cost: { amount: 0.0083, currency: 'CNY', knownEntries: 1, parts: { input: 0.0083, output: 0, cacheRead: 0, cacheWrite: 0 } },
      saved: { amount: 0.0039, currency: 'CNY', entries: 1 },
      tokens: { input: 8303, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0, missing: 0 },
      entries: 1,
    },
  })
  assert.equal(ok, true)
  s.recordEntry('sid-1', entry(0.000442))
  const t = s.totals('sid-1')
  assert.equal(Number(t.cost.amount.toFixed(6)), 0.008742)
  assert.equal(t.cost.knownEntries, 2)
  assert.equal(t.tokens.input, 9303)
  assert.equal(t.saved.amount, 0.0039)
})

test('已有实时条目时不恢复，避免旧快照与新账重复计', () => {
  const s = store()
  s.recordEntry('sid-2', entry(0.001))
  const ok = s.restore('sid-2', {
    sessionId: 'sid-2',
    totals: { cost: { amount: 0.5, currency: 'CNY', knownEntries: 10 }, tokens: { input: 99999 } },
  })
  assert.equal(ok, false)
  assert.equal(s.totals('sid-2').cost.amount, 0.001)
  assert.equal(s.totals('sid-2').tokens.input, 1000)
})

test('空快照/没有 totals 时不建立假基线', () => {
  const s = store()
  assert.equal(s.restore('sid-3', null), false)
  assert.equal(s.restore('sid-3', {}), false)
  assert.equal(s.totals('sid-3').cost.amount, null)
  assert.equal(s.totals('sid-3').entries, 0)
})

test('恢复的条目计入累计条目数，空态判据不会把有金额的会话当成空会话', () => {
  const s = store()
  s.restore('sid-4', {
    totals: { cost: { amount: 0.0083, currency: 'CNY', knownEntries: 2 }, tokens: { input: 8300 } },
  })
  const t = s.totals('sid-4')
  assert.equal(t.entries, 2)
  assert.ok(t.cost.amount > 0)
})
