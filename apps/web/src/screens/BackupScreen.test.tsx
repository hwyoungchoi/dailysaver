import 'fake-indexeddb/auto'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BackupOperationRecord, ExpenseRecord } from '../domain/models'
import {
  BrowserBackupFileGateway,
  createBackupContent,
  previewBackupContent,
  readBackupSnapshot,
} from '../storage/backupArchive'
import { IndexedDbSavingsRepository } from '../storage/indexedDbRepository'
import { createManualBackup } from '../storage/backupManager'
import {
  prepareOverwriteConfirmation,
  restoreBackupOverwrite,
} from '../storage/restoreManager'
import { BackupScreen } from './BackupScreen'

const repositories: IndexedDbSavingsRepository[] = []

afterEach(async () => {
  cleanup()
  vi.restoreAllMocks()
  await Promise.all(repositories.splice(0).map((repository) => repository.close()))
})

describe('BackupScreen restore confirmation', () => {
  it.each([8, 9])('shows schema %i as preview only and disables restore', async (version) => {
    const repository = new IndexedDbSavingsRepository(`schema9-ui-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const now = new Date().toISOString()
    const content = await createBackupContent(await readBackupSnapshot(repository), {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const envelope = JSON.parse(content) as { schemaVersion: number; content: string }
    const payload = JSON.parse(atob(envelope.content)) as {
      schemaVersion: number; dataStructureId: string; includedData: string[]; data: unknown; sha256: string
    }
    envelope.schemaVersion = version
    payload.schemaVersion = version
    const metadata = {
      schemaVersion: version, dataStructureId: payload.dataStructureId,
      includedData: payload.includedData, data: payload.data,
    }
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(metadata))))
    payload.sha256 = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
    envelope.content = btoa(JSON.stringify(payload))
    vi.spyOn(BrowserBackupFileGateway.prototype, 'read').mockResolvedValue(JSON.stringify(envelope))
    render(<BackupScreen repository={repository}
      settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
      onSaveSettings={async () => true} onDataRestored={async () => {}} />)
    fireEvent.click(screen.getByRole('tab', { name: '복원' }))
    fireEvent.change(screen.getByLabelText('JSON 백업 파일 선택'), {
      target: { files: [new File([''], 'schema9.json', { type: 'application/json' })] },
    })
    expect(await screen.findByText(/schema 9 작업 이력과 금융 효과를 안전하게 처리할 수 없어/)).toBeTruthy()
    expect((screen.getByRole('button', { name: '이 백업으로 덮어쓰기' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('radio', { name: '기존 데이터와 병합' }) as HTMLInputElement).disabled).toBe(false)
    expect(screen.getByRole('radio', { name: '기존 데이터와 병합' }).closest('fieldset')?.disabled).toBe(true)
  })

  it('shows an ownerless restore as unverified and does not offer a forced retry', async () => {
    const repository = new IndexedDbSavingsRepository(`review-ui-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const id = crypto.randomUUID()
    const now = new Date().toISOString()
    await repository.commit([{ type: 'put', store: 'backupOperations', value: {
      id, kind: 'restore-merge', occurredAt: now, appVersion: '0.0.0', status: 'in-progress',
    } }])
    render(<BackupScreen repository={repository}
      settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
      onSaveSettings={async () => true} onDataRestored={async () => {}} />)
    fireEvent.click(screen.getByRole('tab', { name: '작업 이력' }))
    fireEvent.click(await screen.findByRole('button', { name: '결과 확인' }))
    expect(await screen.findByText(new RegExp(`작업 ID: ${id}`))).toBeTruthy()
    expect(await screen.findByText(/결과 확인 필요 · restore-merge/)).toBeTruthy()
    expect(screen.getByText(/미반영 여부는 이 화면에서 확정할 수 없습니다/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /재실행/ })).toBeNull()
    expect((await repository.get('backupOperations', id))?.status).toBe('needs-review')
  })

  it('warns about excluded deleted expenses without showing their names in preview', async () => {
    const repository = new IndexedDbSavingsRepository(`private-preview-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const now = new Date().toISOString()
    const expense: ExpenseRecord = {
      id: crypto.randomUUID(), name: '보이지 않아야 할 이름', amountWon: 100,
      occurredAt: now, createdAt: now, updatedAt: now,
    }
    await repository.commitIfRevision([{ type: 'put', store: 'expenses', value: expense }],
      (await repository.readSnapshot([])).revision)
    await createManualBackup(repository, { fileName: 'backup', compressed: false }, now)
    await repository.commitIfRevision([
      { type: 'delete', store: 'expenses', id: expense.id },
      { type: 'put', store: 'permanentDeletionIds', value: {
        id: crypto.randomUUID(), store: 'expenses', targetId: expense.id, deletedAt: now,
      } },
    ], (await repository.readSnapshot([])).revision)
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<BackupScreen repository={repository}
      settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
      onSaveSettings={async () => true} onDataRestored={async () => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: '미리보기/복원' }))
    expect(await screen.findByText(`복원 불가 · ${expense.id}`)).toBeTruthy()
    expect(screen.queryByText(/보이지 않아야 할 이름/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '이 백업으로 덮어쓰기' }))
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(2))
    expect(confirm.mock.calls[1][0]).toContain('원본 상세를 복원할 수 없으며 제외')
    await screen.findByText('복원과 데이터 기본 검증을 완료했습니다. 24시간 이내에 취소할 수 있습니다.')
    expect(await repository.get('expenses', expense.id)).toBeUndefined()
  })

  it('rejects an overwrite when data changes after the confirmation', async () => {
    const repository = new IndexedDbSavingsRepository(`overwrite-ui-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const now = new Date().toISOString()
    await createManualBackup(repository, { fileName: 'backup', compressed: false }, now)
    const commit = repository.commitIfRevision.bind(repository)
    const concurrent: ExpenseRecord = {
      id: 'concurrent', name: '새 지출', amountWon: 100,
      occurredAt: now, createdAt: now, updatedAt: now,
    }
    let injected = false
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (!injected && operations.some((op) =>
        op.store === 'backupArtifacts' && op.type === 'put' && op.value.kind === 'rollback',
      )) {
        injected = true
        await commit([{ type: 'put', store: 'expenses', value: concurrent }],
          (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision, lease, mutation)
    }
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<BackupScreen repository={repository}
      settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
      onSaveSettings={async () => true} onDataRestored={async () => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: '미리보기/복원' }))
    fireEvent.click(await screen.findByRole('button', { name: '이 백업으로 덮어쓰기' }))
    expect((await screen.findByRole('alert')).textContent).toContain('다시 확인해 주세요')
    expect(confirm).toHaveBeenCalledOnce()
    expect(await repository.list('expenses')).toEqual([concurrent])
  })

  it('warns about legacy undo and asks again after a confirmation race', async () => {
    const repository = new IndexedDbSavingsRepository(`legacy-ui-${crypto.randomUUID()}`)
    repositories.push(repository)
    await repository.initialize()
    const now = new Date().toISOString()
    const snapshot = await readBackupSnapshot(repository)
    const content = await createBackupContent(snapshot, {
      compressed: false, encryption: { kind: 'none' }, createdAt: now,
    })
    const preview = await previewBackupContent(content)
    const exceptions = { expenseIds: new Set<string>() }
    const prepared = await prepareOverwriteConfirmation(repository, preview, now, exceptions)
    await restoreBackupOverwrite(repository, preview, now, exceptions, prepared.confirmation)
    const operation = (await repository.list('backupOperations'))[0] as
      BackupOperationRecord & { undoFingerprint?: string }
    delete operation.undoFingerprint
    await repository.commit([{ type: 'put', store: 'backupOperations', value: operation }])

    const commit = repository.commitIfRevision.bind(repository)
    const concurrent: ExpenseRecord = {
      id: 'concurrent', name: '새 지출', amountWon: 100,
      occurredAt: now, createdAt: now, updatedAt: now,
    }
    let injected = false
    repository.commitIfRevision = async (operations, revision, lease, mutation) => {
      if (!injected && operations.some((op) =>
        op.store === 'backupOperations' && op.type === 'put' && op.value.kind === 'restore-undo',
      )) {
        injected = true
        await commit([{ type: 'put', store: 'expenses', value: concurrent }],
          (await repository.readSnapshot([])).revision)
      }
      await commit(operations, revision, lease, mutation)
    }
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<BackupScreen repository={repository}
      settings={{ id: 'app-settings', theme: 'system', fontSize: 'medium' }}
      onSaveSettings={async () => true} onDataRestored={async () => {}} />)
    fireEvent.click(screen.getByRole('tab', { name: '작업 이력' }))
    fireEvent.click(await screen.findByRole('button', { name: '복원 취소' }))
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
    expect(confirm.mock.calls[0][0]).toContain('이후 변경 여부를 확인할 수 없습니다')
    expect(confirm.mock.calls[0][0]).toContain('이후 변경 사항이 복원 전 상태로 교체')
    expect((await screen.findByRole('alert')).textContent).toContain('다시 확인해 주세요')
    const undoAttempt = (await repository.listRestoreOperations()).find(({ kind }) => kind === 'restore-undo')
    if (!undoAttempt) throw new Error('Expected the interrupted undo request to be recorded')
    expect(undoAttempt).toMatchObject({ status: 'needs-review', targetOperationId: operation.id })
    expect(await screen.findByText(undoAttempt.id)).toBeTruthy()
    expect(await repository.list('expenses')).toEqual([concurrent])
  })
})
