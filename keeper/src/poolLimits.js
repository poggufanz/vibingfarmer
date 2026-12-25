// Shared utilization threshold for the keeper lifeboat radar and the frontend testnet pool gate.
// The keeper still reads LIFEBOAT_UTIL_RESUME_BPS (defaultConfig in lifeboat.js) and can override
// this default via the environment; this module only prevents the two defaults from drifting.
export const POOL_UTILIZATION_LIMIT_BPS = 8500;