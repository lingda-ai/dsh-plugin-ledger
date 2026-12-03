import assert from 'node:assert/strict'
import test from 'node:test'

import { formatBadgeAmount } from '../lib/client.src.js'

// 徽章金额的可见契约：
// 1) 分位以下的真实花费不能被四舍五入成 "0.00"——那和"没记账"看起来一样；
// 2) 大于 1 元保持两位，别把整齐的账单变成长小数。

test('小额保留有效位，不被舍成 0', () => {
  assert.equal(formatBadgeAmount(0.00148), '0.0015')
  assert.equal(formatBadgeAmount(0.0009), '0.0009')
  assert.equal(formatBadgeAmount(0.01), '0.01')
  assert.equal(formatBadgeAmount(0.0999), '0.1')
})

test('1 元以上两位，不做无意义尾零', () => {
  assert.equal(formatBadgeAmount(1), '1.00')
  assert.equal(formatBadgeAmount(12.345), '12.35')
  assert.equal(formatBadgeAmount(2.005), '2.00')
})

test('真正为零的金额不进入这个函数（组件直接不渲染）', () => {
  // 0 元是"没记到账"，不是"这一句免费"：调用方必须拦住。
  assert.equal(formatBadgeAmount(0), '0')
})
