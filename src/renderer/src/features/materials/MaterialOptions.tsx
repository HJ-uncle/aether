import { useMemo, type JSX, type PointerEvent } from 'react'
import { materialNameKey, type MaterialCard } from '@shared/project-material-contract'
import { useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { materialKindLabel, type MaterialChoice } from './material-ui-scope'
import './material-library.css'

export interface MaterialPickerProps {
  choices: readonly MaterialChoice[]
  notice?: string
  onSelect: (choice: MaterialChoice) => void
}
export type MaterialPickerOption = { id: string; kind: 'material'; choice: MaterialChoice }
export function matchesMaterial(card: MaterialCard, keyword: string): boolean {
  const key = materialNameKey(keyword)
  return [card.name, ...card.aliases].some(value => {
    const name = materialNameKey(value)
    return name.includes(key) || name.replace(/\s/g, '').includes(key.replace(/\s/g, ''))
  })
}
export function useMaterialOptions(materials: MaterialPickerProps | undefined, query: string) {
  return useMemo<MaterialPickerOption[]>(() => {
    const key = materialNameKey(query)
    const exact = ({ card }: MaterialChoice): boolean => [card.name, ...card.aliases].some(text => materialNameKey(text) === key)
    return materials?.choices.filter(({ card }) => !card.archived && matchesMaterial(card, query))
      .sort((a, b) => Number(exact(b)) - Number(exact(a)))
      .slice(0, key ? 24 : 4).map(choice => ({ id: `material:${choice.scope.library}:${choice.card.id}:${choice.card.version}`, kind: 'material', choice })) ?? []
  }, [materials?.choices, query])
}
export function MaterialOption({ choice: { scope, card }, active, id, onActivate, onSelect }: {
  choice: MaterialChoice; active: boolean; id?: string
  onActivate: (event: PointerEvent<HTMLButtonElement>) => void; onSelect: () => void
}): JSX.Element {
  const t = useT()
  const alternates = Math.max(0, card.images.length - 1)
  const source = scope.library === 'shared' ? t('materials.options.sourceShared') : t('materials.options.sourceLegacy')
  const description = `${source} · ${materialKindLabel(card.kind)} · v${card.version} · ${alternates > 0 ? t('materials.common.primaryWithAlternates', { count: alternates }) : t('materials.common.primaryImage')}`
  return <button type="button" role="option" tabIndex={-1} id={id} aria-selected={active} data-reference-kind="material" data-material-id={card.id} data-material-library={scope.library}
    className={`mention-ref-picker__item${active ? ' is-active' : ''}`} title={[card.name, description, card.aliases.join(t('materials.common.listSeparator')), card.description].filter(Boolean).join('\n')}
    onMouseDown={event => event.preventDefault()} onPointerEnter={onActivate} onPointerMove={onActivate} onClick={onSelect}>
    <span className="mention-ref-picker__icon" aria-hidden="true"><Icon name="library" size={16} /></span>
    <span className="mention-ref-picker__copy"><strong>{card.name}</strong><small>{description}</small></span>
  </button>
}
export function MaterialOptionGroup({ children, notice }: { children: JSX.Element[]; notice?: string }): JSX.Element | null {
  const t = useT()
  if (!children.length && !notice) return null
  return <div role="group" aria-label={t('materials.options.groupLabel')} className="mention-ref-picker__group">
    <div className="mention-ref-picker__heading" aria-hidden="true">{t('materials.options.groupLabel')}</div>{children}
    {!children.length && notice ? <div className="mention-ref-picker__more" role="status">{notice}</div> : null}
  </div>
}
