// Cloudflare Pages Function → POST /api/agent-index/pnl-sync
import handler from '../../../api/agent-index.js'
import { toPagesFunction } from '../../../api/_pagesAdapter.js'

export const onRequest = toPagesFunction(handler)
