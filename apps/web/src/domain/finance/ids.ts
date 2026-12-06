export type IdFactory = () => string

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function createUuid(): string {
  return crypto.randomUUID()
}

export function assertUuid(value: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new TypeError(`Expected a UUID, received: ${value}`)
  }
}
