import type { SavingsRepository } from './repository'

export interface SqliteSavingsRepository extends SavingsRepository {
  readonly backend: 'sqlite'
}

export type SqliteSavingsRepositoryFactory = () => Promise<SqliteSavingsRepository>
