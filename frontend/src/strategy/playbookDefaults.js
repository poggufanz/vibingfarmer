// Named defaults for the first Playbook draft and Arena. These are starting
// values for testing, not measured results; callers may override them explicitly.
export const PLAYBOOK_SCHEMA = 'vf.playbook/1'
export const DEFAULT_MAX_TRANCHE_BPS = 1000
export const DEFAULT_MIN_INTERVAL_SECONDS = 86400
export const DEFAULT_MAX_POOL_UTILIZATION_BPS = 8500
export const DEFAULT_MAX_EVIDENCE_AGE_SECONDS = 900
export const DEFAULT_LADDER = Object.freeze([
  Object.freeze({ capBps: 1000, minRuns: 0, minAgeSeconds: 0 }),
  Object.freeze({ capBps: 4000, minRuns: 3, minAgeSeconds: 259200 }),
  Object.freeze({ capBps: 10000, minRuns: 10, minAgeSeconds: 1209600 }),
])
export const ARENA_MIN_REPETITIONS = 3
export const ARENA_DEFAULT_REPETITIONS = 3
export const ARENA_COST_RATIO_LIMIT = 1.5

export const DEFAULT_PLAYBOOK = Object.freeze({
  schema: PLAYBOOK_SCHEMA,
  name: 'Masuk pelan, keluar cepat',
  goal: 'Bunga pinjaman USDC dengan likuiditas terjaga',
  limits: Object.freeze({
    maxTrancheBps: DEFAULT_MAX_TRANCHE_BPS,
    minIntervalSeconds: DEFAULT_MIN_INTERVAL_SECONDS,
    maxPoolUtilizationBps: DEFAULT_MAX_POOL_UTILIZATION_BPS,
    maxEvidenceAgeSeconds: DEFAULT_MAX_EVIDENCE_AGE_SECONDS,
  }),
  ladder: DEFAULT_LADDER,
  exitRules: Object.freeze([
    Object.freeze({
      id: 'pool-crowded',
      when: Object.freeze({ field: 'utilizationBps', op: '>=', value: 9500 }),
      action: 'exit_all',
    }),
    Object.freeze({
      id: 'oracle-diverged',
      when: Object.freeze({ field: 'oracleDivergenceBps', op: '>=', value: 2500 }),
      action: 'exit_all',
    }),
  ]),
  guidance: 'Tunda masuk jika kepadatan pool naik pada tiga pembacaan terakhir.',
  failurePolicy: Object.freeze({ missingEvidence: 'hold', modelUnavailable: 'hold' }),
})
