import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { IndexedDbSavingsRepository } from './storage/indexedDbRepository'
import { createBackupContent, getOrCreateDeviceBackupKey, previewBackupContent, readBackupSnapshot } from './storage/backupArchive'
import { planBackupMerge, prepareOverwriteConfirmation, resolveBackupMerge, restoreBackupMerge, restoreBackupOverwrite } from './storage/restoreManager'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('finance operation UI', () => {
  it('checks a lost commit response and reuses the completed ID after remount', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const original = IndexedDbSavingsRepository.prototype.commitIfRevision
    let responseLost = false
    vi.spyOn(IndexedDbSavingsRepository.prototype, 'commitIfRevision').mockImplementation(
      async function (this: IndexedDbSavingsRepository, operations, revision) {
        await original.call(this, operations, revision)
        if (!responseLost && operations.some((operation) =>
          operation.store === 'financeOperations' && operation.type === 'put' && operation.value.status === 'completed')) {
          responseLost = true
          throw new Error('injected lost response')
        }
      },
    )
    const first = render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    fireEvent.change(await screen.findByLabelText('금액'), { target: { value: '8000' } })
    fireEvent.change(screen.getByLabelText('날짜와 시간 (KST)'), { target: { value: '2020-01-02T12:00' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect(screen.getByText('8,000원', { selector: '.savings-balance-card strong' })).toBeTruthy())
    expect(responseLost).toBe(true)
    const repository = new IndexedDbSavingsRepository()
    await repository.initialize()
    const [operation] = await repository.list('financeOperations')
    expect(operation.status).toBe('completed')
    expect(await repository.list('savingsLedger')).toHaveLength(1)
    first.unmount()

    render(<App />)
    await screen.findByRole('heading', { name: '홈', level: 1 })
    fireEvent.click(await screen.findByText('금융 작업 이력 및 재시도'))
    fireEvent.click(screen.getByRole('button', { name: '이 ID로 확인·재시도' }))
    fireEvent.click(screen.getAllByRole('button', { name: '저축' })[0])
    fireEvent.change(await screen.findByLabelText('금액'), { target: { value: '8000' } })
    fireEvent.change(screen.getByLabelText('날짜와 시간 (KST)'), { target: { value: '2020-01-02T12:00' } })
    fireEvent.click(screen.getByRole('button', { name: '저축 거래 등록' }))
    await waitFor(() => expect((screen.getByLabelText('금액') as HTMLInputElement).value).toBe(''))
    expect(await repository.list('financeOperations')).toHaveLength(1)
    expect(await repository.list('savingsLedger')).toHaveLength(1)
    expect(screen.getByText('8,000원', { selector: '.savings-balance-card strong' })).toBeTruthy()

    const now = new Date().toISOString()
    const backup = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const preview = await previewBackupContent(backup)
    const restored = new IndexedDbSavingsRepository(`ui-backup-${crypto.randomUUID()}`)
    await restored.initialize()
    try {
      await getOrCreateDeviceBackupKey(restored, now)
      const oldBackup = await previewBackupContent(await createBackupContent(await readBackupSnapshot(restored), {
        compressed: false, encryption: { kind: 'none' }, createdAt: now,
      }))
      for (let attempt = 0; attempt < 2; attempt++) {
        const plan = await planBackupMerge(await readBackupSnapshot(restored), preview.snapshot)
        const resolved = resolveBackupMerge(plan, new Map())
        await restoreBackupMerge(restored, resolved.snapshot, resolved.resolvedCount, plan.duplicateCount, now)
      }
      expect(await restored.list('savingsLedger')).toHaveLength(1)
      expect(await restored.list('financeOperations')).toMatchObject([{ id: operation.id, status: 'completed' }])
      const exceptions = { expenseIds: new Set<string>() }
      const { confirmation } = await prepareOverwriteConfirmation(restored, oldBackup, now, exceptions)
      await restoreBackupOverwrite(restored, oldBackup, now, exceptions, confirmation)
      expect(await restored.list('savingsLedger')).toHaveLength(0)
      expect(await restored.list('financeOperations')).toMatchObject([{ id: operation.id, status: 'completed', resultNeedsReview: true }])
    } finally {
      await restored.close()
    }
    await repository.close()
  })
})
