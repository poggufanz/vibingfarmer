// Agent memory: write after execution, read on next run, display in graph detail

const MEMORY_STORAGE_KEY = 'yv_memory'

/**
 * Create a memory entry.
 * @param {string} step - 'swap' | 'approve' | 'deposit'
 * @param {'success'|'failed'} status
 * @param {object} data - arbitrary step data
 * @param {string} [lesson] - optional lesson learned
 * @returns {object} memory entry
 */
export function createEntry(step, status, data = {}, lesson = '') {
  return {
    timestamp: Math.floor(Date.now() / 1000),
    step,
    status,
    ...data,
    ...(lesson ? { lesson } : {}),
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Append entries to agent memory. Storage is best-effort history: quota/full/blocked/parse
 * failures are swallowed so memory never changes a transaction's outcome.
 * @param {string} agentId
 * @param {string} sessionId
 * @param {string} vault
 * @param {object[]} entries
 */
export function writeMemory(agentId, sessionId, vault, entries) {
  try {
    const all = loadAllMemory()
    if (!isPlainObject(all[agentId])) {
      all[agentId] = { agentId, sessionId, vault, entries: [] }
    }
    if (!Array.isArray(all[agentId].entries)) all[agentId].entries = []
    all[agentId].entries.push(...entries)
    all[agentId].sessionId = sessionId
    all[agentId].vault = vault
    localStorage.setItem(MEMORY_STORAGE_KEY, JSON.stringify(all))
  } catch {
    // localStorage may be full, blocked, or unavailable — history must not affect the result.
  }
}

/**
 * Load memory for agent.
 * @param {string} agentId
 * @returns {{ agentId, sessionId, vault, entries }|null}
 */
export function readMemory(agentId) {
  return loadAllMemory()[agentId] || null
}

/**
 * Load all agent memories. Stored JSON that is not a plain object (null, array, primitive) is
 * treated as empty.
 * @returns {object} map of agentId → memory object
 */
export function loadAllMemory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(MEMORY_STORAGE_KEY) || '{}')
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Build lesson string from execution result.
 * @param {string} vault
 * @param {object} result - { shares, gasUsed, error }
 * @returns {string}
 */
export function buildLesson(vault, result) {
  if (result.error) return `Vault ${vault.slice(0, 8)} failed: ${result.error}`
  return `Vault ${vault.slice(0, 8)} accepted the deposit. ${result.shares} shares received.`
}

/** Clear all memory from localStorage. */
export function clearMemory() {
  localStorage.removeItem(MEMORY_STORAGE_KEY)
}
