/**
 * 权限门拦截周报：把 Hub 的 /gate/summary 渲染成一份可读的 Markdown。
 *
 * 只读聚合数字，不碰事件原文——周报要能贴在群里，就不能带命令内容。
 */
import { writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export function renderGateReport(summary, options = {}) {
    const days = Number(summary?.days ?? options.days ?? 7)
    const since = summary?.since ? new Date(summary.since).toISOString().slice(0, 10) : "—"
    const decisions = Array.isArray(summary?.decisions) ? summary.decisions : []
    const total = decisions.reduce((sum, row) => sum + Number(row.count ?? 0), 0)
    const get = (name) => Number(decisions.find((row) => row.decision === name)?.count ?? 0)
    const deny = get("deny")
    const ask = get("ask")
    const auto = get("auto")
    const denyRate = total > 0 ? (deny / total) * 100 : 0

    const lines = []
    lines.push(`# 权限门拦截周报（${since} 起 ${days} 天）`)
    lines.push("")
    lines.push(`- 判定总数：**${total}**`)
    lines.push(`- 放行 ${auto} / 问人 ${ask} / **拦截 ${deny}**（拦截占比 ${denyRate.toFixed(1)}%）`)
    lines.push("")
    lines.push("## 拦截的规则")
    lines.push("")
    const rules = Array.isArray(summary?.deniedRules) ? summary.deniedRules : []
    if (rules.length === 0) {
        lines.push("这周没有触发 deny 规则。")
    } else {
        lines.push("| 规则 / 结论 | 次数 |")
        lines.push("|---|---|")
        for (const row of rules.slice(0, 10)) {
            lines.push(`| \`${row.verdict ?? "unknown"}\` | ${row.count ?? 0} |`)
        }
    }
    lines.push("")
    lines.push("## 怎么看这份数")
    lines.push("")
    lines.push("- 只看聚合：事件原文留在机器上，Hub 侧只有判定、规则名与时间。")
    lines.push("- deny 突然变多通常意味着有人在批量跑脚本，或规则新上线；ask 变多则可能是默认动作被收紧。")
    lines.push("- 数据窗口按 Hub 的 `days` 参数计算，跨周对比请看相邻两份周报的“判定总数”。")
    lines.push("")
    lines.push(`> 数据来源：Hub \`/agentops/api/openapi/gate/summary?days=${days}\``)
    return lines.join("\n") + "\n"
}

/** 直接跑：node lib/gate-report.mjs --hub <url> --key <机器密钥> [--days 7] [--out file] */
async function main() {
    const args = process.argv.slice(2)
    const read = (name, fallback) => {
        const i = args.indexOf(`--${name}`)
        return i >= 0 && args[i + 1] ? args[i + 1] : fallback
    }
    const hub = read("hub", process.env.HUB_URL)
    const key = read("key", process.env.HUB_KEY)
    const days = read("days", "7")
    const out = read("out", null)
    if (!hub || !key) {
        console.error("用法：node lib/gate-report.mjs --hub <url> --key <机器密钥> [--days 7] [--out 文件]")
        process.exit(2)
    }
    const url = `${hub.replace(/\/$/, "")}/gate/summary?days=${days}`
    const response = await fetch(url, { headers: { "X-API-Key": key } })
    const body = await response.json().catch(() => null)
    if (!response.ok || body?.code !== 20000) {
        console.error(`拉取失败：HTTP ${response.status} ${body?.message ?? ""}`)
        process.exit(1)
    }
    const markdown = renderGateReport(body.data, { days })
    if (out) {
        writeFileSync(out, markdown)
        console.log(`已写入 ${out}`)
    } else {
        process.stdout.write(markdown)
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(String(error?.message ?? error))
        process.exit(1)
    })
}
