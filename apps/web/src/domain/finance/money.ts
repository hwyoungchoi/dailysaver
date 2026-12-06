export function assertWonAmount(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer in KRW.`)
  }
}

export function assertSignedWonAmount(value: number, label = 'amount'): void {
  if (!Number.isSafeInteger(value)) {
    throw new RangeError(`${label} must be a safe integer in KRW.`)
  }
}

export function addWon(left: number, right: number): number {
  assertSignedWonAmount(left, 'left amount')
  assertSignedWonAmount(right, 'right amount')

  const result = left + right
  assertSignedWonAmount(result, 'sum')
  return result
}

export function subtractWon(left: number, right: number): number {
  assertSignedWonAmount(left, 'left amount')
  assertSignedWonAmount(right, 'right amount')

  const result = left - right
  assertSignedWonAmount(result, 'difference')
  return result
}
