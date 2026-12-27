#!/usr/bin/env node
// Lint the Node-side packages (relayer, keeper, root scripts) with the repo-root standalone
// ESLint toolchain. No reformatting is performed; errors fail, warnings are not configured.
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
let ESLint
try {
  const rootRequire = createRequire(path.join(repoRoot, 'package.json'))
  ;({ ESLint } = rootRequire('eslint'))
} catch (error) {
  if (error?.code === 'MODULE_NOT_FOUND' || /Cannot find module/.test(String(error))) {
    console.error(
      'lint-backend: install repo-root dev dependencies first: npm ci (at repository root)'
    )
    process.exit(2)
  }
  throw error
}

const explicitTargets = process.argv.slice(2)
const cwdName = path.basename(process.cwd())
const targets =
  explicitTargets.length > 0
    ? explicitTargets
    : ['relayer', 'keeper'].includes(cwdName)
      ? [cwdName]
      : ['relayer', 'keeper', 'scripts']

let eslint
try {
  eslint = new ESLint({
    cwd: repoRoot,
    overrideConfigFile: path.join(repoRoot, 'eslint.backend.config.mjs'),
  })
} catch (error) {
  if (error?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find module/.test(String(error))) {
    console.error(
      'lint-backend: install repo-root dev dependencies first: npm ci (at repository root)'
    )
    process.exit(2)
  }
  throw error
}

const results = await eslint.lintFiles(targets)
const errorCount = results.reduce((total, result) => total + result.errorCount, 0)
const warningCount = results.reduce((total, result) => total + result.warningCount, 0)
if (errorCount > 0 || warningCount > 0) {
  const formatter = await eslint.loadFormatter('stylish')
  const output = await formatter.format(results)
  if (output) process.stderr.write(output)
}
if (errorCount > 0) {
  console.error(`lint-backend FAILED — ${errorCount} error(s) in ${targets.join(', ')}`)
  process.exitCode = 1
} else {
  console.log(
    `lint-backend OK — ${results.length} file(s) checked in ${targets.join(', ')} with 0 errors`
  )
}
