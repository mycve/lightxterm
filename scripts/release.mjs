import { randomUUID } from 'node:crypto'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const mode = process.argv[2]
if (!['--sync', '--check', '--ci'].includes(mode) || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/release.mjs --sync | --check | --ci')
}

const root = new URL('../', import.meta.url)
const url = path => new URL(path, root)
const read = path => readFileSync(url(path), 'utf8')
const release = /^# ((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})\r?\n([\s\S]*)$/.exec(read('RELEASE.md'))
if (!release || !release[2].trim()) {
  throw new Error('RELEASE.md must start with "# X.Y.Z" and contain release notes')
}
const [, version, notes] = release

const packageManifest = JSON.parse(read('package.json'))
const packageLock = JSON.parse(read('package-lock.json'))
const tauri = JSON.parse(read('src-tauri/tauri.conf.json'))
packageManifest.version = version
packageLock.version = version
packageLock.packages[''].version = version
tauri.version = version

const cargo = read('src-tauri/Cargo.toml')
const cargoPackage = /^\[package\]\r?\n[^\[]*/m.exec(cargo)
if (!cargoPackage || !/^version\s*=\s*"[^"]+"\s*$/m.test(cargoPackage[0])) {
  throw new Error('Missing package version in src-tauri/Cargo.toml')
}
const cargoVersion = cargoPackage[0].replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`)
const json = data => JSON.stringify(data, null, 2) + '\n'
const outputs = new Map([
  ['package.json', json(packageManifest)],
  ['package-lock.json', json(packageLock)],
  ['src-tauri/tauri.conf.json', json(tauri)],
  ['src-tauri/Cargo.toml', cargo.replace(cargoPackage[0], () => cargoVersion)],
])

const outdated = [...outputs].filter(([path, content]) => {
  const original = read(path)
  return path.endsWith('.json')
    ? JSON.stringify(JSON.parse(original)) !== JSON.stringify(JSON.parse(content))
    : original !== content
})
if (mode === '--sync') {
  for (const [path, content] of outdated) writeFileSync(url(path), content, 'utf8')
} else if (outdated.length) {
  throw new Error(`Version files out of sync: ${outdated.map(([path]) => path).join(', ')}. Run npm run release:sync.`)
}

if (mode === '--ci') {
  if (process.env.GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`Expected release tag v${version}`)
  }
  const output = process.env.GITHUB_OUTPUT
  if (!output) throw new Error('GITHUB_OUTPUT is required in CI')
  const delimiter = randomUUID()
  appendFileSync(output, `body<<${delimiter}\n${notes.trim()}\n${delimiter}\n`, 'utf8')
}
console.log(`Release v${version}`)
