import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { ColorPicker, type ColorPickerProps } from '@renderer/ui/ColorPicker'

export function AccentColorPicker(props: Omit<ColorPickerProps, 'title' | 'hexLabel'>): JSX.Element {
  const t = useT()
  return <ColorPicker {...props} hexLabel={t('settings.appearance.accent.hexLabel')} />
}
