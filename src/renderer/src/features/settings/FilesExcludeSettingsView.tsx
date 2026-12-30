import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { DEFAULT_FILES_EXCLUDE } from '@shared/ipc'
import { ExcludeSettingsView, useExcludeSettings } from './ExcludeSettingsView'

/**
 * 文件排除设置（files.exclude）
 *
 * 命中的文件与目录不显示在资源管理器中。改动即时生效 —— 资源管理器立刻重建树。
 * 编辑界面与「搜索排除」共用（见 ExcludeSettingsView），这里只负责文案与字段。
 */
export function FilesExcludeSettingsView(): JSX.Element {
  const t = useT()
  const [value, setValue] = useExcludeSettings('filesExclude')

  return (
    <ExcludeSettingsView
      settingKey="filesExclude"
      className="settings-view--files-exclude"
      value={value}
      defaults={DEFAULT_FILES_EXCLUDE}
      onChange={setValue}
      legend={t('settings.filesExclude.legend')}
      ariaLabel={t('settings.filesExclude.ariaLabel')}
      emptyHint={t('settings.filesExclude.emptyHint')}
      placeholder={t('settings.filesExclude.placeholder')}
      hint={
        <>
          {t('settings.filesExclude.hintPart1')} <code>*.log</code>{' '}
          {t('settings.filesExclude.hintPart2')} <code>src/generated</code>{' '}
          {t('settings.filesExclude.hintPart3')}
        </>
      }
    />
  )
}
