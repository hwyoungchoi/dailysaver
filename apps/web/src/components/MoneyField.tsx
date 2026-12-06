import { formatNumberInput } from '../lib/format'

interface MoneyFieldProps {
  id: string
  label: string
  value: string
  onChange: (value: string) => void
  min?: number
  required?: boolean
  disabled?: boolean
}

export function MoneyField({
  id,
  label,
  value,
  onChange,
  min = 0,
  required = true,
  disabled = false,
}: MoneyFieldProps) {
  return (
    <label className="field" htmlFor={id}>
      <span>{label}</span>
      <div className="money-input-wrap">
        <input
          aria-label={label}
          autoComplete="off"
          disabled={disabled}
          id={id}
          inputMode="numeric"
          min={min}
          onChange={(event) => onChange(formatNumberInput(event.target.value))}
          pattern="[0-9,]*"
          placeholder="0"
          required={required}
          type="text"
          value={value}
        />
        <span aria-hidden="true">원</span>
      </div>
    </label>
  )
}
