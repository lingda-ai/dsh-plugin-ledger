import { test } from "node:test"
import assert from "node:assert/strict"

import { renderGateReport } from "../lib/gate-report.mjs"

test("周报：总数、占比与规则表", () => {
    const md = renderGateReport({
        days: 7,
        since: "2026-11-26T03:53:53Z",
        decisions: [
            { decision: "auto", count: 1 },
            { decision: "ask", count: 1 },
            { decision: "deny", count: 3 },
        ],
        deniedRules: [
            { verdict: "deny-rule:rm-recursive", count: 2 },
            { verdict: "deny-rule:no recursive rm", count: 1 },
        ],
    })
    assert.match(md, /判定总数：\*\*5\*\*/)
    assert.match(md, /\*\*拦截 3\*\*（拦截占比 60.0%）/)
    assert.match(md, /`deny-rule:rm-recursive` \| 2/)
})

test("周报：没有 deny 时给出明确说明，不留空表", () => {
    const md = renderGateReport({ days: 7, decisions: [{ decision: "auto", count: 4 }], deniedRules: [] })
    assert.match(md, /这周没有触发 deny 规则。/)
    assert.ok(!md.includes("|---|---|"), "空表不该出现")
    assert.match(md, /拦截占比 0.0%/)
})

test("周报：规则表最多 10 行", () => {
    const deniedRules = Array.from({ length: 14 }, (_, i) => ({ verdict: `rule-${i}`, count: 1 }))
    const md = renderGateReport({ days: 7, decisions: [{ decision: "deny", count: 14 }], deniedRules })
    assert.ok(md.includes("rule-9"))
    assert.ok(!md.includes("rule-10"))
})
