// skillLoader.js
// Loads vault advisor skill with user-override support.
// Priority: user (localStorage) > user file > bundled default > hardcoded fallback
//
// NOTE: the default lives in src/ so it is imported with Vite's `?raw` suffix
// (bundled, always available). A fetch() against src/ paths would 404 in Vite.
import defaultSkill from './default/vault-advisor.md?raw'

const USER_SKILL_PATH = '/skills/user/vault-advisor.md' // optional: only if hosted in public/
const LOCALSTORAGE_KEY = 'yv_user_skill'
const SKILL_FETCH_TIMEOUT_MS = 5_000

export async function loadVaultSkill() {
  // Priority 1: localStorage (user pasted a custom skill via UI)
  const localSkill = localStorage.getItem(LOCALSTORAGE_KEY)
  if (localSkill && localSkill.trim().length > 100) {
    console.log('[SkillLoader] Using user skill from localStorage')
    return { content: localSkill, source: 'user-local' }
  }

  // Priority 2: user file served from public/ (optional)
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(SKILL_FETCH_TIMEOUT_MS)
        : undefined
    const res = await fetch(USER_SKILL_PATH, signal ? { signal } : undefined)
    if (res.ok) {
      const text = await res.text()
      // guard against SPA fallback returning index.html
      if (text.trim().length > 100 && !text.trimStart().startsWith('<')) {
        console.log('[SkillLoader] Using user skill from file')
        return { content: text, source: 'user-file' }
      }
    }
  } catch {}

  // Priority 3: bundled default skill
  if (defaultSkill && defaultSkill.trim().length > 100) {
    console.log('[SkillLoader] Using default skill')
    return { content: defaultSkill, source: 'default' }
  }

  // Priority 4: hardcoded fallback (should never reach here)
  console.warn('[SkillLoader] All skill sources failed, using minimal fallback')
  return {
    content:
      'You are a DeFi yield advisor. Recommend vaults from this catalog based on user risk level.\n\n[VAULT_CATALOG_JSON]\n\nRespond in JSON only.',
    source: 'fallback',
  }
}

export function saveUserSkill(markdownContent) {
  localStorage.setItem(LOCALSTORAGE_KEY, markdownContent)
}

export function clearUserSkill() {
  localStorage.removeItem(LOCALSTORAGE_KEY)
}
