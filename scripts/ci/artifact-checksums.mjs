#!/usr/bin/env node
// Emit deterministic SHA-256 checksum lines for the artifacts CI actually built:
// web bundle (frontend/dist), extension bundle (frontend/extension-dist), and Soroban wasm
// contracts (soroban/target/.../release/*.wasm). Paths are artifact-relative and sorted.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

function fail(message) {
  console.error(`artifact-checksums: ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  const options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!['--web', '--extension', '--soroban', '--out'].includes(arg)) {
      fail(`unknown argument ${arg}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) fail(`${arg} requires a path`)
    options[arg.slice(2)] = value
    index += 1
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
const explicitKinds = ['web', 'extension', 'soroban'].filter((kind) => options[kind] !== undefined)

const inputs = {}
if (explicitKinds.length > 0) {
  for (const kind of explicitKinds) inputs[kind] = path.resolve(process.cwd(), options[kind])
} else {
  const webDefault = path.join(repoRoot, 'frontend', 'dist')
  const extensionDefault = path.join(repoRoot, 'frontend', 'extension-dist')
  if (existsSync(webDefault)) inputs.web = webDefault
  if (existsSync(extensionDefault)) inputs.extension = extensionDefault
  for (const candidate of [
    path.join(repoRoot, 'soroban', 'target', 'wasm32v1-none', 'release'),
    path.join(repoRoot, 'soroban', 'target', 'wasm32-unknown-unknown', 'release'),
  ]) {
    if (existsSync(candidate) && readdirSync(candidate).some((name) => name.endsWith('.wasm'))) {
      inputs.soroban = candidate
      break
    }
  }
}

if (Object.keys(inputs).length === 0) {
  fail(
    'no built artifacts found; run the web/extension/Soroban builds or pass --web/--extension/--soroban'
  )
}

function walkFiles(dir) {
  const entries = []
  for (const name of readdirSync(dir).sort()) {
    const full = path.join(dir, name)
    const stat = lstatSync(full)
    if (stat.isDirectory()) entries.push(...walkFiles(full))
    else if (stat.isFile()) entries.push(full)
  }
  return entries
}

const lines = []
for (const kind of ['web', 'extension', 'soroban']) {
  if (!inputs[kind]) continue
  const root = inputs[kind]
  if (!existsSync(root) || !lstatSync(root).isDirectory()) {
    fail(`${kind} artifact directory not found: ${root}`)
  }
  let files
  if (kind === 'soroban') {
    files = readdirSync(root)
      .filter((name) => name.endsWith('.wasm'))
      .map((name) => path.join(root, name))
      .filter((full) => lstatSync(full).isFile())
      .sort()
    if (files.length === 0) fail(`no Soroban wasm files found in ${root}`)
  } else {
    files = walkFiles(root)
    if (files.length === 0) fail(`no ${kind} artifact files found in ${root}`)
  }
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/')
    const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
    lines.push(`${digest}  ${kind}/${relative}`)
  }
}

lines.sort((a, b) => {
  const pathA = a.slice(66)
  const pathB = b.slice(66)
  return pathA < pathB ? -1 : pathA > pathB ? 1 : 0
})
const manifest = `${lines.join('\n')}\n`

if (options.out) {
  const outPath = path.resolve(process.cwd(), options.out)
  mkdirSync(path.dirname(outPath), { recursive: true })
  writeFileSync(outPath, manifest)
  console.log(`artifact-checksums OK — wrote ${lines.length} digest(s) to ${outPath}`)
} else {
  process.stdout.write(manifest)
}
