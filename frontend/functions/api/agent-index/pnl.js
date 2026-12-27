// Cloudflare Pages Function → GET /api/agent-index/pnl
import handler from '../../../api/agent-index.js'
import { toPagesFunction } from '../../../api/_pagesAdapter.js'

export const onRequest = toPagesFunction(handler)
