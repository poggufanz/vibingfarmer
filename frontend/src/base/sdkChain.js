// Base SDK chain descriptor owned by the lazy Base/ZeroDev modules. Keeping the real viem
// baseSepolia object here (not in eager config.js) preserves its contracts (multicall3),
// formatters, and serializers for signing/reads without pulling viem/chains into the entry graph.
import { baseSepolia } from 'viem/chains'

export const BASE_CHAIN = baseSepolia
