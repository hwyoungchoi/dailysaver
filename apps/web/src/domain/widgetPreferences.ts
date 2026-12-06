import type { WidgetPreferences } from './models'

export const DEFAULT_WIDGET_PREFERENCES: WidgetPreferences = {
  theme: 'system',
  transparencyPercent: 0,
  fontSize: 'medium',
  smallLayout: 'balance',
  largeLayout: 'summary',
  automaticRefreshEnabled: true,
  automaticRefreshMinutes: 15,
  manualRefreshEnabled: true,
}

export function normalizeWidgetPreferences(
  preferences?: Partial<WidgetPreferences>,
): WidgetPreferences {
  return { ...DEFAULT_WIDGET_PREFERENCES, ...preferences }
}
