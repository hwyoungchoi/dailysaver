import 'fake-indexeddb/auto'
import { afterEach, describe, expect, it } from 'vitest'
import { IndexedDbSavingsRepository } from './indexedDbRepository'
import { runSettlementCatchUp } from './settlementScheduler'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('runSettlementCatchUp', () => {
  it('settles missed KST dates in order and does not duplicate them on resume', async () => {
    const repository = new IndexedDbSavingsRepository(`catchup-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    await repository.commit([
      {
        type: 'put',
        store: 'settings',
        value: { id: 'app-settings', theme: 'system', fontSize: 'medium' },
      },
      {
        type: 'put',
        store: 'budgetRules',
        value: {
          id: '00000000-0000-4000-8000-000000000001',
          kind: 'base',
          amountWon: 1000,
          effectiveFrom: '2026-12-03',
          sequence: 0,
        },
      },
    ])

    await runSettlementCatchUp(repository, '2026-12-06T00:01:00+09:00')
    await runSettlementCatchUp(repository, '2026-12-06T00:02:00+09:00')

    const settlements = (await repository.list('settlements'))
      .sort((left, right) => left.date.localeCompare(right.date))
    expect(settlements.map(({ date, creditedSurplusWon }) => [date, creditedSurplusWon]))
      .toEqual([
        ['2026-12-03', 1000],
        ['2026-12-04', 1000],
        ['2026-12-05', 1000],
      ])
    expect(await repository.list('savingsLedger')).toHaveLength(3)
    expect(await repository.list('notifications')).toHaveLength(3)
  })

  it('does not settle dates without any tracked finance start date', async () => {
    const repository = new IndexedDbSavingsRepository(`empty-catchup-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()

    await runSettlementCatchUp(repository, '2026-12-06T00:01:00+09:00')

    await expect(repository.list('settlements')).resolves.toEqual([])
  })
})
