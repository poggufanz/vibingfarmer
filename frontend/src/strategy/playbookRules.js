// frontend/src/strategy/playbookRules.js
// ACE per-role playbook catalog — READ FROM the living rule store. The AI
// wizard council (councilReview.js) shows each specialist ONLY its role's
// ACTIVE SEED rules and must cite from them. AI-proposed candidates are never
// shown or allowed for citation; pruned/retired seeds drop out. The
// {id, description} shape is preserved for the existing councilReview prompt
// builder. Seed content lives in seeds.js.
import { getRules } from './ruleStore.js'

/** Active seed rules for a role, shaped {id, description} for the council prompt. */
export function rulesForRole(role) {
  return getRules({ role, status: 'active' })
    .filter((r) => r.origin === 'seed')
    .map((r) => ({ id: r.id, description: r.text }))
}

export function ruleIdsForRole(role) {
  return rulesForRole(role).map((r) => r.id)
}

export function allRuleIds() {
  return getRules({ status: 'active' })
    .filter((r) => r.origin === 'seed')
    .map((r) => r.id)
}

export function isValidRuleForRole(role, ruleId) {
  return ruleIdsForRole(role).includes(ruleId)
}

/** Back-compat: councilReview.js imports ROLE_RULES and indexes by role. */
export const ROLE_RULES = {
  get yield() {
    return rulesForRole('yield')
  },
  get risk() {
    return rulesForRole('risk')
  },
  get market() {
    return rulesForRole('market')
  },
  get proposer() {
    return rulesForRole('proposer')
  },
  get 'risk-compliance'() {
    return rulesForRole('risk-compliance')
  },
  get validator() {
    return rulesForRole('validator')
  },
}
