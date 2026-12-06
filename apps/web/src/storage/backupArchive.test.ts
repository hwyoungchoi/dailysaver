import { describe, expect, it } from 'vitest'
import type { BackupSnapshot } from './backupArchive'
import {
  backupFileName,
  createBackupContent,
  normalizeBackupFileName,
  previewBackupContent,
} from './backupArchive'

const createdAt = '2026-12-06T03:00:00+09:00'
const emptySnapshot: BackupSnapshot = {
  settings: [],
  budgetRules: [],
  expenses: [],
  savingsLedger: [],
  settlements: [],
  overdrafts: [],
  wishlist: [],
  notifications: [],
  backupOperations: [],
  errorLogs: [],
  permanentDeletionIds: [],
  expenseDeletionEvents: [],
  financialDeletionAudits: [],
  financeOperations: [],
}

describe('portable JSON backup archives', () => {
  it('creates and previews each supported compression/encryption combination', async () => {
    const options = [
      { compressed: false, encryption: { kind: 'none' } as const },
      { compressed: true, encryption: { kind: 'none' } as const },
      { compressed: false, encryption: { kind: 'password', password: 'a-secure-passphrase' } as const },
      { compressed: true, encryption: { kind: 'password', password: 'a-secure-passphrase' } as const },
    ]

    for (const option of options) {
      const content = await createBackupContent(emptySnapshot, {
        ...option,
        createdAt,
      })
      const preview = await previewBackupContent(
        content,
        option.encryption.kind === 'password' ? option.encryption.password : undefined,
      )
      expect(preview).toMatchObject({
        createdAt,
        compressed: option.compressed,
        encrypted: option.encryption.kind === 'password',
        integrity: 'valid',
      })
      expect(preview.includedCounts?.expenses).toBe(0)
    }
  })

  it('rejects incorrect passwords and malformed or tampered backup files', async () => {
    const encrypted = await createBackupContent(emptySnapshot, {
      compressed: false,
      encryption: { kind: 'password', password: 'correct-password' },
      createdAt,
    })
    await expect(previewBackupContent(encrypted, 'wrong-password')).rejects.toThrow(
      '비밀번호가 틀렸거나',
    )
    await expect(previewBackupContent('not-json')).rejects.toThrow('올바른 JSON')

    const clear = await createBackupContent(emptySnapshot, {
      compressed: false,
      encryption: { kind: 'none' },
      createdAt,
    })
    const envelope = JSON.parse(clear) as { content: string }
    const payload = JSON.parse(atob(envelope.content)) as { sha256: string }
    payload.sha256 = '0'.repeat(64)
    envelope.content = btoa(JSON.stringify(payload))
    await expect(previewBackupContent(JSON.stringify(envelope))).rejects.toThrow(
      '무결성 검사',
    )
  })

  it('uses informative localized filenames and normalizes user-provided extensions', () => {
    const date = new Date('2026-12-05T18:00:00.000Z')
    expect(backupFileName(date, false, false)).toBe('하루저금_20261206_030000.json')
    expect(backupFileName(date, true, true)).toBe('하루저금_20261206_030000.json.gz.enc')
    expect(normalizeBackupFileName('내 백업.json', true, false)).toBe('내 백업.json.gz')
  })
})
