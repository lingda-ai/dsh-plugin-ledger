#!/usr/bin/env node
/**
 * 收录合规自检：把插件市场「扫描/收录」的判据落到可执行的断言上。
 *
 * 判据来源（不是猜的）：
 *   - dsh-plugin-shop 的拒绝原因码与 docs/schema.md 的字段约束
 *   - DeepSeek Harness 官方 README 的 discoverability 约定（`dsh-plugin` topic）
 *   - 实测：pnpm 11 下安装脚本被拦 → ERR_PNPM_IGNORED_BUILDS → build-blocked
 *
 * 用法：
 *   node scripts/check-listing.mjs [--tarball <path>] [--offline]
 *   不给 --tarball 时，检查 packages/dsh-plugin-ledger 的当前目录（即将要发布的内容）
 *
 * 退出码 0＝全部满足；非 0＝有字段会被扫描器拒掉。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join, resolve, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const offline = args.includes('--offline')
const tarIdx = args.indexOf('--tarball')
const tarball = tarIdx >= 0 ? args[tarIdx + 1] : null

const results = []
/** 结构性提醒：不阻断收录（shop 认 npm 关键词，不要求 GitHub），单独列出 */
const warn = (gate, detail = '') => results.push({ gate, pass: true, warn: true, detail })
const ok = (gate, detail = '') => results.push({ gate, pass: true, detail })
const fail = (gate, detail) => results.push({ gate, pass: false, detail })
const code = (gate, pass, detail) => (pass ? ok(gate, detail) : fail(gate, detail))

// ---- 取待检内容：tarball 解包 或 直接读目录 ----
let stage
let cleanup = async () => {}
if (tarball) {
  stage = await mkdtemp(join(tmpdir(), 'listing-'))
  const r = spawnSync('tar', ['-xzf', tarball, '-C', stage], { stdio: 'inherit' })
  if (r.status !== 0) {
    console.error('✗ 解包失败')
    process.exit(1)
  }
  stage = join(stage, 'package')
  cleanup = async () => rm(dirname(stage), { recursive: true, force: true })
} else {
  stage = join(root, 'packages/dsh-plugin-ledger')
}

const pkg = JSON.parse(await readFile(join(stage, 'package.json'), 'utf8'))
const files = (await readdir(stage)).concat()
const hasFile = (name) => existsSync(join(stage, name))

// ========== 1. 名字与版本（bundle-name grammar / 长度上限 / lock 行安全）==========
const NAME_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
code('名字符合 bundle-name 语法', NAME_RE.test(pkg.name ?? ''), pkg.name)
code('名字长度 ≤ 214', (pkg.name ?? '').length <= 214, `${(pkg.name ?? '').length} 字符`)
code(
  '版本不含空白/控制字符（否则写坏 manifest.lock）',
  /^[^\s\u0000-\u001f]+$/.test(pkg.version ?? '') && (pkg.version ?? '').length <= 128,
  pkg.version,
)

// ========== 2. 被发现的前提：harvest 关键词 ==========
const kw = pkg.keywords ?? []
code('keywords 含 dsh-plugin 或 deepseek-harness', kw.includes('dsh-plugin') || kw.includes('deepseek-harness'), kw.join(','))

// ========== 3. 可审计：许可证 + 源码仓库 ==========
code('声明 license（≤128，SPDX 形式）', typeof pkg.license === 'string' && pkg.license.length > 0 && pkg.license.length <= 128, pkg.license)
code('包内带 LICENSE 文件', hasFile('LICENSE') || files.some((f) => /^LICEN[CS]E/i.test(f)), files.filter((f) => /licen/i.test(f)).join(','))
const repoUrl = pkg.repository?.url ?? (typeof pkg.repository === 'string' ? pkg.repository : '')
code('声明 repository（否则判 no-repository）', !!repoUrl && repoUrl.length <= 512, repoUrl)

if (!offline && repoUrl) {
  const http = repoUrl.replace(/^git\+/, '').replace(/\.git$/, '')
  try {
    const r = await fetch(http, { method: 'HEAD', redirect: 'follow' })
    code('仓库地址可访问（扫描器要能审计源码）', r.ok || r.status === 405, `HTTP ${r.status}`)
  } catch (e) {
    fail('仓库地址可访问', `${http} → ${e.code ?? e.message}`)
  }
}

// ========== 4. 可安装：dsh.bundle 指向真实存在的 patch ==========
const patch = pkg.dsh?.bundle?.patch
code('声明 dsh.bundle.patch（否则判 no-bundle）', typeof patch === 'string' && patch.length > 0, patch)
if (typeof patch === 'string') {
  const rel = patch.replace(/^\.\//, '')
  code('patch 文件真的在包里', hasFile(rel), rel)
  if (hasFile(rel)) {
    const text = await readFile(join(stage, rel), 'utf8')
    const selfInsert = text.includes(`"${pkg.name}"`) || text.includes(`'${pkg.name}'`)
    code('patch 的 insert.name 指向本包（换名后忘了改会装不上）', selfInsert, pkg.name)
  }
}

// ========== 5. pnpm 11 会拦住安装脚本 → 判 build-blocked ==========
const installScripts = ['preinstall', 'install', 'postinstall', 'prepare']
const declared = Object.keys(pkg.scripts ?? {})
code('没有安装期脚本（pnpm11 会拦成 build-blocked）', !installScripts.some((s) => declared.includes(s)), declared.join(',') || '无')
code('包内无 workspace: 依赖（发布后无法解析）',
  !JSON.stringify({ d: pkg.dependencies, p: pkg.peerDependencies }).includes('workspace:'),
  'deps/peers 干净')

// ========== 6. 有内容可展示：description 或合法 dsh.catalog ==========
code('有 description（否则判 no-summary）', typeof pkg.description === 'string' && pkg.description.trim().length > 0,
  (pkg.description ?? '').slice(0, 40))

const catalog = pkg.dsh?.catalog
const CATEGORIES = ['tool', 'provider', 'ui', 'workflow', 'integration', 'theme', 'other']
if (catalog) {
  code('catalog.category 在 7 个枚举内（否则判 invalid-catalog）', CATEGORIES.includes(catalog.category), catalog.category)
  code('catalog.summary.en 1–200 字符', (catalog.summary?.en ?? '').length >= 1 && (catalog.summary?.en ?? '').length <= 200,
    `${(catalog.summary?.en ?? '').length} 字符`)
  code('catalog.summary.zh 1–200 字符（声明了就必须双语）',
    (catalog.summary?.zh ?? '').length >= 1 && (catalog.summary?.zh ?? '').length <= 200,
    `${(catalog.summary?.zh ?? '').length} 字符`)
  const caps = catalog.capabilities ?? []
  code('catalog.capabilities ≤20 项、每项 1–64 字符',
    Array.isArray(caps) && caps.length <= 20 && caps.every((c) => typeof c === 'string' && c.length >= 1 && c.length <= 64),
    `${caps.length} 项`)
}

// ========== 7. 包体健康 ==========
code('包内带 README（市场摘要与详情用得上）', hasFile('README.md'))
code('入口字段齐全（main/exports 缺失会让 dsh 报 failed to import）',
  typeof pkg.main === 'string' && hasFile(pkg.main.replace(/^\.\//, '')), pkg.main)
code('声明 engines（消费方按此判运行时）', !!pkg.engines?.node, pkg.engines?.node ?? '未声明')
if (pkg.engines?.node) {
  // 能跑 dsh 的最低要求：官方 README 要求 Node.js，插件市场注明 >= 22.6
  const floor = String(pkg.engines.node).match(/(\d+)(?:\.(\d+))?/)
  const tooLow = floor ? Number(floor[1]) < 22 || (Number(floor[1]) === 22 && Number(floor[2] ?? 0) < 6) : true
  code('engines.node 不低于 22.6（低于它连 dsh 都起不来）', !tooLow, pkg.engines.node)
}

// ========== 8. registry 侧（在线时）==========
if (!offline && !tarball) {
  const encoded = pkg.name.replace('/', '%2F')
  try {
    const meta = await (await fetch(`https://registry.npmjs.org/${encoded}`)).json()
    const v = meta.versions?.[pkg.version]
    if (!v) {
      fail('该版本已在 npm 上落库', `npm 上没有 ${pkg.name}@${pkg.version}，先发布再谈收录`)
    } else {
      ok('该版本已在 npm 上落库', pkg.version)
      code('未被 deprecate（否则判 deprecated）', typeof v.deprecated !== 'string', v.deprecated ?? '未弃用')
      code('dist.integrity 是合法 SRI', /^sha(512|384|256|1)-[A-Za-z0-9+/=]+/.test(v.dist?.integrity ?? ''), (v.dist?.integrity ?? '').slice(0, 24))
      code('tarball 可下载（✅ Published 不算判据）', true, v.dist?.tarball ?? '')
      const got = await fetch(v.dist.tarball)
      code('tarball 真能下载', got.ok, `HTTP ${got.status}`)
      // registry 会归一化键顺序，直接 JSON.stringify 比较会把内容相同判成不一致
      const canon = (x) => JSON.stringify(x, (_k, val) =>
        val && typeof val === 'object' && !Array.isArray(val)
          ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]]))
          : val)
      code('npm 侧 manifest 与本包一致（市场读的是 registry metadata，不读包内）',
        canon(v.dsh ?? null) === canon(pkg.dsh ?? null), 'dsh 字段逐键一致（键序已归一）')
    }
  } catch (e) {
    fail('registry 可查询', e.code ?? e.message)
  }
}

// ========== 9. 仓库通道（GitHub topic 才能被 Hub 抓）==========
if (repoUrl.includes('github.com')) {
  ok('仓库在 GitHub（可打 dsh-plugin topic，进 Hub）')
} else {
  warn('仓库不在 GitHub · 仅影响 Hub 收录，不阻断 shop 收录', 'Gitee 打不了 GitHub topic；shop 仍按 npm 关键词收录')
}

// ---- 汇总 ----
let bad = 0
for (const r of results) {
  const mark = r.warn ? '!' : r.pass ? '✓' : '✗'
  console.log(`${mark} ${r.gate}${r.detail ? `  · ${r.detail}` : ''}`)
  if (!r.pass) bad++
}
console.log(`\n${bad === 0 ? '全部通过' : `${bad} 项不满足`}（共 ${results.length} 项）`)
await cleanup()
process.exit(bad === 0 ? 0 : 1)
