import type { JSX } from 'react'
import { useT } from '@renderer/core/i18n'
import { DEFAULT_SEARCH_EXCLUDE } from '@shared/ipc'
import { ExcludeSettingsView, useExcludeSettings } from './ExcludeSettingsView'

/**
 * 搜索排除设置（search.exclude）
 *
 * 搜索结果 = files.exclude 与 search.exclude 的并集，
 * 同名键以本表为准 —— 因此默认被排除的依赖目录可以在这里写 false 放回来，
 * 用户也不必为了搜索再抄一遍文件排除里已有的规则。
 */
export function SearchExcludeSettingsView(): JSX.Element {
  const t = useT()
  const [value, setValue] = useExcludeSettings('searchExclude')

  return (
    <ExcludeSettingsView
      settingKey="searchExclude"
      className="settings-view--search-exclude"
      value={value}
      defaults={DEFAULT_SEARCH_EXCLUDE}
      onChange={setValue}
      legend={t('settings.searchExclude.legend')}
      ariaLabel={t('settings.searchExclude.ariaLabel')}
      emptyHint={t('settings.searchExclude.emptyHint')}
      placeholder={t('settings.searchExclude.placeholder')}
      hint={
        <>
          {t('settings.searchExclude.hintPart1')} <code>node_modules</code>{' '}
          {t('settings.searchExclude.hintPart2')}
        </>
      }
    />
  )
}
