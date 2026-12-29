// Cloudflare Pages Function → /api/harness/* (Playbook compiler + arena).
import harnessRoute from '../../../api/harness.js'
import { toPagesFunction } from '../../../api/_pagesAdapter.js'

export const onRequest = toPagesFunction(harnessRoute)
