// Trusted server-side mapping list for recorded arena cases. The production list
// is intentionally empty until real evidence is reviewed; there is no endpoint
// to add cases from a request body. Snapshots are always loaded from D1 by key
// and verified against digest/content by the case loader.
import { validateSnapshotKey } from '../../src/strategy/arenaCases.js'

export const TRUSTED_RECORDED_CASE_MAPPINGS = Object.freeze([])

function keyTime(key) {
  return key.scheduled_at ?? key.scheduledAt
}

async function resolveSnapshot(store, ref) {
  if (ref?.snapshot) return ref.snapshot
  if (!store || typeof store.getPoolSnapshotByKey !== 'function') return null
  const key = ref.key
  return store.getPoolSnapshotByKey({
    network: key.network,
    pool: key.pool,
    vault: key.vault,
    scheduledAt: keyTime(key),
  })
}

/** Resolve trusted mappings into recorded-case entries for buildRecordedCases(). */
export async function loadTrustedRecordedEntries({
  store = null,
  mappings = TRUSTED_RECORDED_CASE_MAPPINGS,
} = {}) {
  if (!Array.isArray(mappings)) throw new Error('Trusted recorded mappings must be an array')
  const entries = []
  for (const mapping of mappings) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
      throw new Error('Invalid trusted recorded mapping')
    }
    if (
      typeof mapping.id !== 'string' ||
      typeof mapping.title !== 'string' ||
      typeof mapping.decisionAt !== 'string' ||
      !mapping.history ||
      !mapping.start?.key ||
      !mapping.end?.key
    ) {
      throw new Error('Invalid trusted recorded mapping shape')
    }
    const startKey = validateSnapshotKey(mapping.start.key)
    const endKey = validateSnapshotKey(mapping.end.key)
    const startRow = await resolveSnapshot(store, mapping.start)
    const endRow = await resolveSnapshot(store, mapping.end)
    const snapshotRefs = [
      {
        key: startKey,
        digest: mapping.start.digest,
        ...(startRow ? { rawSnapshot: startRow } : {}),
        ...(mapping.observation ? { observation: mapping.observation } : {}),
      },
      {
        key: endKey,
        digest: mapping.end.digest,
        ...(endRow ? { rawSnapshot: endRow } : {}),
      },
    ]
    entries.push({
      id: mapping.id,
      title: mapping.title,
      split: mapping.split,
      history: mapping.history,
      judgement: mapping.judgement,
      startKey,
      endKey,
      evidence: {
        kind: 'recorded',
        decisionAt: mapping.decisionAt,
        sufficient: true,
        reasonCode: null,
        snapshotRefs,
      },
      ...(mapping.modelUnavailable !== undefined
        ? { modelUnavailable: mapping.modelUnavailable }
        : {}),
      ...(mapping.disturbance !== undefined ? { disturbance: mapping.disturbance } : {}),
    })
  }
  return entries
}
