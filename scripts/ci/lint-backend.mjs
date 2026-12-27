#!/usr/bin/env node
// Lint the Node-side packages (relayer, keeper, root scripts) with the frontend's installed
// ESLint dependency. No reformatting is performed; errors fail, warnings are not configured.
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const frontendRequire = createRequire(path.join(repoRoot, 'frontend', 'package.json'))
const { ESLint } = frontendRequire('eslint')

const explicitTargets = process.argv.slice(2)
const cwdName = path.basename(process.cwd())
const targets =
  explicitTargets.length > 0
    ? explicitTargets
    : ['relayer', 'keeper'].includes(cwdName)
      ? [cwdName]
      : ['relayer', 'keeper', 'scripts']

const eslint = new ESLint({
  cwd: repoRoot,
  overrideConfigFile: path.join(repoRoot, 'frontend', 'eslint.backend.config.mjs'),
})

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
