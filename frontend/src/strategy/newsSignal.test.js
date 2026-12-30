import { describe, expect, it } from 'vitest'
import { typedNewsFromSearchData } from './newsSignal.js'

const classify = (title) => typedNewsFromSearchData({ results: [{ title }] })
const safe = [
  'hackathon',
  'hackathons',
  'hack-a-thon',
  'HackerOne',
  'HackerNoon',
  'Hacker News',
  'Hacker House',
  'Hacker Houses',
  'drainage',
]
describe('news classifier safe terms', () => {
  it.each(safe)('treats %s as calm', (term) =>
    expect(classify(term)).toMatchObject({
      status: 'known',
      riskType: 'none',
      severity: 'none',
      turbulence: 'calm',
    })
  )
  it.each(['Stellar hackathon project hacked', 'HackerOne reports Blend exploit'])(
    'retains %s risk',
    (title) =>
      expect(classify(title)).toMatchObject({
        riskType: 'exploit',
        severity: 'high',
        turbulence: 'turbulent',
      })
  )
  it.each([
    'hack',
    'hacked',
    'hackers',
    'hacking',
    'cyberattack',
    'exploitable',
    'drained',
    'wallet drainer',
    'insolvency',
    'collapsed',
    'depegged',
  ])('retains %s turbulence', (term) => expect(classify(term).turbulence).toBe('turbulent'))
  it.each(['USDC de-pegs', 'de-pegged', 'Stablecoin collapsing'])(
    'classifies %s as depeg',
    (title) =>
      expect(classify(title)).toMatchObject({
        riskType: 'depeg',
        severity: 'high',
        turbulence: 'turbulent',
      })
  )
})
it.each(['de‑peg', 'de−peg', 'de﹣peg'])('classifies Unicode hyphen %s as depeg', (term) => {
  expect(classify('USDC ' + term + 's')).toMatchObject({
    riskType: 'depeg',
    severity: 'high',
    turbulence: 'turbulent',
  })
})
it.each(['the USDe pegged token grows', 'code pegged to USD', 'side pegs'])(
  'does not classify embedded peg %s as depeg',
  (term) => {
    expect(classify(term)).toMatchObject({ riskType: 'none', severity: 'none', turbulence: 'calm' })
  }
)
it.each(['USDC de-pegs', 'de‑pegged', 'USDC de pegged', '(de-peg)', 'usdc-de-peg'])(
  'keeps valid depeg %s',
  (term) => {
    expect(classify(term)).toMatchObject({
      riskType: 'depeg',
      severity: 'high',
      turbulence: 'turbulent',
    })
  }
)
