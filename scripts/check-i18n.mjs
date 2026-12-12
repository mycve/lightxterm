/**
 * 校验脚本（不参与打包，纯 Node 运行）：
 *  1. 扫描 src 下所有 t('...') / t("...") 字面量，确认 en-US 与 zh-CN 都有对应 key
 *  2. 确认两个语言包的 key 结构完全一致（防止只加一边）
 *  3. 反向检查：语言包里定义了但代码里从未使用的 key（仅提示）
 *
 * 用法: node scripts/check-i18n.mjs
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = process.cwd()
const SRC = join(ROOT, 'src')

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else out.push(full)
  }
  return out
}

function flatten(obj, prefix = '', out = []) {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === 'object') flatten(value, path, out)
    else out.push(path)
  }
  return out
}

async function loadLocale(name) {
  const mod = await import(pathToFileURL(join(SRC, 'i18n', 'locales', `${name}.ts`)).href)
  return mod.default
}

const zh = await loadLocale('zh-CN')
const en = await loadLocale('en-US')

const zhKeys = new Set(flatten(zh))
const enKeys = new Set(flatten(en))

// —— 1. 两个语言包结构一致性 ——
const onlyZh = [...zhKeys].filter((k) => !enKeys.has(k))
const onlyEn = [...enKeys].filter((k) => !zhKeys.has(k))

// —— 2. 代码里用到的 key 是否都已定义 ——
const USED = new Set()
const DYNAMIC_PREFIXES = []
const files = walk(SRC).filter((f) => /\.(vue|ts)$/.test(f))

const KEY_SHAPE = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9_]+)+$/

/**
 * 抽取所有 t(...) 调用的实参源码（做括号配对 + 跳过字符串字面量）。
 * 这样既能覆盖 t(cond ? 'a.b' : 'c.d') 这类非字面量写法，
 * 又不会把 id: 'dock.sftp' 之类的普通字符串误判成 i18n key。
 */
function extractTCallArgs(code) {
  const args = []
  const re = /(?<![\w.])\$?t\(/g
  let m
  while ((m = re.exec(code))) {
    let i = m.index + m[0].length
    let depth = 1
    let quote = null
    const start = i
    while (i < code.length && depth > 0) {
      const ch = code[i]
      if (quote) {
        if (ch === '\\') {
          i += 2
          continue
        }
        if (ch === quote) quote = null
      } else if (ch === "'" || ch === '"' || ch === '`') {
        quote = ch
      } else if (ch === '(') {
        depth++
      } else if (ch === ')') {
        depth--
      }
      i++
    }
    args.push(code.slice(start, i - 1))
  }
  return args
}

for (const file of files) {
  const code = readFileSync(file, 'utf8')

  // 动态 key：t(`density.${x}`) -> 记录前缀
  for (const m of code.matchAll(/\bt\(\s*`([A-Za-z0-9_.]*)\$\{/g)) DYNAMIC_PREFIXES.push(m[1])

  for (const arg of extractTCallArgs(code)) {
    for (const m of arg.matchAll(/'([^'\n]*)'/g)) {
      if (KEY_SHAPE.test(m[1])) USED.add(m[1])
    }
    for (const m of arg.matchAll(/"([^"\n]*)"/g)) {
      if (KEY_SHAPE.test(m[1])) USED.add(m[1])
    }
  }
}

const missing = [...USED].filter((k) => !zhKeys.has(k) || !enKeys.has(k)).sort()
const unused = [...zhKeys].filter((k) => !USED.has(k)).sort()

// 动态前缀覆盖到的 key 视为已使用
const dynamicCovered = new Set()
for (const prefix of DYNAMIC_PREFIXES) {
  for (const k of zhKeys) if (k.startsWith(prefix)) dynamicCovered.add(k)
}

const problems = []
if (onlyZh.length) problems.push(`zh-CN 独有 key: ${onlyZh.join(', ')}`)
if (onlyEn.length) problems.push(`en-US 独有 key: ${onlyEn.join(', ')}`)
if (missing.length) problems.push(`代码引用了未定义的 key: ${missing.join(', ')}`)

console.log(`扫描文件: ${files.length}`)
console.log(`代码中静态引用的 key: ${USED.size}`)
console.log(`zh-CN key 总数: ${zhKeys.size} / en-US key 总数: ${enKeys.size}`)
console.log(`动态前缀: ${DYNAMIC_PREFIXES.length ? [...new Set(DYNAMIC_PREFIXES)].join(', ') : '（无）'}`)

const reallyUnused = unused.filter((k) => !dynamicCovered.has(k))
if (reallyUnused.length) {
  console.log(`\n提示：以下 key 未被静态引用（可能是死文案，仅提示不报错）:\n  ${reallyUnused.join('\n  ')}`)
}

if (problems.length) {
  console.error('\n❌ 校验失败:')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}

console.log('\n✅ i18n 校验通过：两语言包结构一致，且所有静态引用的 key 均已定义。')
