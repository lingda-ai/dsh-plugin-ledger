import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 宿主「已安装插件」列表的展示名来自包的 locale/<lang>.json 的 meta.title。
 * 缺这份文件或没把它写进 exports / files 时，宿主会退回显示包名
 * （@lingda-ai/dsh-plugin-ledger），这就是 0.1.41 及以前线上看到的样子。
 * 这个测试把这条约束钉死，避免以后发了新版本又变回包名。
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const readJson = async (rel) => JSON.parse(await readFile(join(root, rel), 'utf8'))

test('locale/zh.json 与 en.json 提供 meta.title / meta.description', async () => {
  const zh = await readJson('locale/zh.json')
  const en = await readJson('locale/en.json')
  assert.equal(zh.meta?.title, '账本')
  assert.equal(en.meta?.title, 'Ledger')
  for (const dict of [zh, en]) {
    assert.equal(typeof dict.meta?.title, 'string')
    assert.ok(dict.meta.title.length > 0)
    assert.equal(typeof dict.meta?.description, 'string')
    assert.ok(dict.meta.description.length > 0)
  }
})

test('package.json 的 exports 暴露 locale/*.json 与 icon，files 把它打进 npm 包', async () => {
  const pkg = await readJson('package.json')
  assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json')
  assert.equal(pkg.exports?.['./icon'], './icon.svg')
  assert.ok(pkg.files?.includes('locale/*.json'))
  assert.ok(pkg.files?.includes('icon.svg'))
})

test('icon.svg 存在且不超过宿主 256 KiB 上限', () => {
  const file = join(root, 'icon.svg')
  assert.ok(existsSync(file), 'icon.svg 缺失')
  const size = statSync(file).size
  assert.ok(size > 0 && size <= 256 * 1024, `icon.svg 大小 ${size} 超出范围`)
})