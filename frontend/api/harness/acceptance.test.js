import { describe, it, expect, vi } from 'vitest'
import { handleRunnerObservation } from './shadowHandler.js'
const snap=(age,util=9500)=>({observed_at:new Date(Date.now()-age*1000).toISOString(),utilization_bps:util,free_balance_units:'10',pps_units:'100',pps_decimals:0})
const store=(row)=>({getLatestPoolSnapshots:vi.fn(async()=>row?[row]:[])})
const chain=(ok=true,util=9500)=>vi.fn(async n=>{if(!ok) throw Error('network'); return n==='get_config'?{utilizationBps:util}:n==='oracleLastPrice'?{value:1,timestamp:new Date().toISOString()}:n==='oracleDecimals'?7:n==='price_per_share'?100:n==='poolBalance'?100:n==='get_reserve'?{total:100}:{}})
const fetcher=(prices=[1,1,1],news=true)=>vi.fn(async url=>({ok:true,json:async()=>url.includes('tavily')?(news?{results:[{title:'markets calm'}]}:{}):url.includes('coingecko')?{usd:prices[0]}:url.includes('kraken')?{result:{USDCUSD:{c:[String(prices[1])]}}}:{data:{amount:String(prices[2])}}}))
const run=(row,cr,fi=fetcher())=>handleRunnerObservation({secret:'s',providedSecret:'s',store:store(row),chainReader:cr,fetchImpl:fi,tavilyApiKey:'k',now:Date.now()})
describe('observation acceptance A-I',()=>{
 it('A live supersedes snapshot and exits',async()=>{const b=(await run(snap(1200),chain())).body;expect(b.source).toBe('live');expect(b.action).toBe('exit_all');expect(b.evidenceAgeSeconds).toBe(0)})
 it('B fallback retains exit',async()=>{const b=(await run(snap(600),chain(false))).body;expect(b.source).toBe('snapshot');expect(b.evidenceAgeSeconds).toBeGreaterThanOrEqual(599);expect(b.action).toBe('exit_all')})
 it('C stale evidence',async()=>{expect((await run(snap(1200),chain(false))).body.action).toBe('evidence_stale')})
 it('D small divergence remains actionable',async()=>{const b=(await run(snap(10,100),chain(),fetcher([.9997,.9997,.9997]))).body;expect(b.oracleDivergenceBps).toBeLessThan(2500)})
 it('E outlier null',async()=>{const b=(await run(snap(10,100),chain(true,100),fetcher([.5,1,1]))).body;expect(b.oracleDivergenceBps).toBeNull();expect(b.action).not.toBe('exit_all')})
 it('F divergence exits',async()=>{const b=(await run(snap(10,100),chain(),fetcher([.7,.7,.7]))).body;expect(b.action).toBe('exit_all')})
 it('G news failure does not block pool',async()=>{const b=(await run(snap(10,100),chain(true,100),fetcher([1,1,1],false))).body;expect(b.evidenceAvailable).toBe(true);expect(b.news.status).toBe('unknown')})
 it('H auth before dependencies',async()=>{const c=chain();const f=fetcher();const b=await handleRunnerObservation({secret:'s',providedSecret:'bad',store:store(snap(1)),chainReader:c,fetchImpl:f});expect(b.status).toBe(401);expect(c).not.toHaveBeenCalled();expect(f).not.toHaveBeenCalled()})
 it('I output excludes credentials and raw news',async()=>{const b=(await run(snap(1,100),chain(true,100),fetcher())).body;expect(JSON.stringify(b)).not.toContain('markets calm');expect(JSON.stringify(b)).not.toContain('markets calm')})
})

describe('production validation and deadline boundaries', () => {
  it('malformed live payload falls back to snapshot', async () => {
    const bad = vi.fn(async n => n === 'get_config' ? { utilizationBps: 5000 } : n === 'oracleLastPrice' ? { value: -1, timestamp: new Date().toISOString() } : {})
    const b = (await run(snap(10, 4000), bad)).body
    expect(b.source).toBe('snapshot')
  })
  it('invalid utilization does not drive a decision', async () => {
    const bad = chain(true, 20000)
    const b = (await run(snap(10, 4000), bad)).body
    expect(b.utilizationBps).toBeNull()
    expect(b.action).toBe('evidence_stale')
  })
  it('slow dependencies respect deadline', async () => {
    const slow = vi.fn(() => new Promise(resolve => setTimeout(() => resolve({ utilizationBps: 100 }), 3000)))
    const started = Date.now(); const b = await run(snap(10, 100), slow); expect(Date.now() - started).toBeLessThan(2800); expect(b.body.source).toBe('snapshot')
  })
})
