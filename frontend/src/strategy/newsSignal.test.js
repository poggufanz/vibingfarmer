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

describe('runner news relevance', () => {
  const forRunner = (...results) =>
    typedNewsFromSearchData({ results }, { runnerRelevantOnly: true })
  const calm = { status: 'known', riskType: 'none', severity: 'none', turbulence: 'calm' }
  const unrelated = { title: 'Drift hacked' }

  it('ignores unrelated reports only when explicitly requested', () => {
    const results = [unrelated, { title: 'Stellar publishes its roadmap' }]
    expect(forRunner(...results)).toMatchObject(calm)
    expect(typedNewsFromSearchData({ results }).riskType).toBe('exploit')
    const answer = { answer: 'USDC depeg', results: [unrelated] }
    expect(typedNewsFromSearchData(answer).riskType).toBe('depeg')
    expect(typedNewsFromSearchData(answer, { runnerRelevantOnly: true })).toMatchObject({
      status: 'unknown',
      reasonCode: 'no-relevant-news',
    })
  })

  it.each([
    'USDC',
    'USD Coin',
    'USD\u00a0Coin',
    'Circle',
    'Stellar',
    'XLM',
    'Soroban',
    'Blend',
    'BLND',
    'YieldBlox',
  ])('matches %s as a whole word, regardless of case', (name) => {
    for (const variant of [name.toLowerCase(), name.toUpperCase()]) {
      expect(forRunner(unrelated, { content: 'Update on (' + variant + ').' })).toMatchObject(calm)
    }
  })

  it.each([
    'blended',
    'circled',
    'encircle',
    'preStellar',
    'USDC2',
    'x_blnd',
    'USD\nCoin',
    'préBlend',
    'Circleé',
  ])('does not accept %s as an entity', (title) => {
    expect(forRunner({ title })).toMatchObject({
      status: 'unknown',
      turbulence: 'unknown',
      reasonCode: 'no-relevant-news',
    })
  })

  it.each([
    ['Blend pool loses $10M', 'Attackers exploited an oracle.'],
    ['XLM market report', 'A quiet start. Trading resumed. [...]\nWallets were hacked.'],
    [
      'DeFi lender halts withdrawals',
      'Blend pools were paused on Monday. An exploit drained the funds.',
    ],
    ['Attackers steal $20M in USDC from Drift', ''],
    ['Monthly report', 'Circle issued $1.2M. Attackers drained a wallet.'],
    ['Daily report', 'Circle issued $1.2M. Stellar reacted. Attackers drained a wallet.'],
    ['Currency markets', 'USDC tracks the U.S. dollar. An exploit drained reserves.'],
    ['Exchange report', 'USDC was stable. A U.S. exchange was hacked.'],
  ])('retains risk from the relevant title or body in "%s"', (title, content) => {
    expect(forRunner({ title, content }, { title: 'Other stablecoin depegged' })).toMatchObject({
      status: 'known',
      riskType: 'exploit',
      severity: 'high',
      turbulence: 'turbulent',
    })
  })

  it.each(['[...]', '\n', '\r\n', '\r'])('resets context at %j', (separator) => {
    expect(
      forRunner({ title: 'Market recap', content: 'Stellar grew.' + separator + 'Drift hacked.' })
    ).toMatchObject(calm)
  })

  it('excludes the unrelated title, preceding sentence and second following sentence', () => {
    expect(
      forRunner(
        {
          title: 'Stablecoin depegs',
          content:
            'Another lender was hacked. How is Soroban doing? It grew! An exploit elsewhere.',
        },
        { content: 'Wallets drained.' }
      )
    ).toMatchObject(calm)
  })

  it('ends context at a new article even when the last sentence named an entity', () => {
    expect(forRunner({ content: 'A note on USDC' }, { content: 'Drift hacked.' })).toMatchObject(
      calm
    )
  })

  it.each([
    'Stellar expanded in the U.S. Volume grew. Drift hacked.',
    'Stellar grew. volume rose. drift hacked.',
  ])('does not carry relevance past a second sentence in "%s"', (content) => {
    expect(forRunner({ content })).toMatchObject(calm)
  })
})
