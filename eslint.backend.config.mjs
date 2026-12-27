// ESLint for the Node-side packages (relayer, keeper, root scripts).
// Deliberately limited to correctness rules that flag real errors; no formatting or stylistic
// rules, and existing intentional patterns (empty catch blocks, unused placeholders) do not fail.
import js from '@eslint/js'
import globals from 'globals'

const rules = {
  ...js.configs.recommended.rules,
  'no-unused-vars': 'off',
  'no-useless-escape': 'off',
  'require-yield': 'off',
  'no-empty': ['error', { allowEmptyCatch: true }],
}

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/extension-dist/**',
      '**/.wrangler/**',
      '**/coverage/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2025,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules,
  },
]
