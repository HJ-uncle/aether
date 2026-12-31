import { useId, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { mediaAspectPair } from '@shared/media-resolution'
import { t, useT } from '@renderer/core/i18n'
import { Icon } from '@renderer/ui/icons'
import { Popover } from '@renderer/ui/Popover'
import './media-preset-input.css'

const QUALITY_NOTE_KEYS: Record<string, string> = {
  low: 'models.mediaPreset.note.low',
  medium: 'models.mediaPreset.note.medium',
  high: 'models.mediaPreset.note.high',
  hd: 'models.mediaPreset.note.hd',
  standard: 'models.mediaPreset.note.standard',
  auto: 'models.mediaPreset.note.auto'
}

const TEXT_NOTE_KEYS: Record<string, string> = {
  '480p': 'models.mediaPreset.note.480p',
  '720p': 'models.mediaPreset.note.720p',
  '1080p': 'models.mediaPreset.note.1080p',
  auto: 'models.mediaPreset.note.auto'
}

const ASPECT_NOTE_KEYS: Record<string, string> = {
  auto: 'models.mediaPreset.note.auto',
  '1:1': 'models.mediaPreset.aspect.1x1',
  '2:3': 'models.mediaPreset.aspect.2x3',
  '3:2': 'models.mediaPreset.aspect.3x2',
  '3:4': 'models.mediaPreset.aspect.3x4',
  '4:3': 'models.mediaPreset.aspect.4x3',
  '9:16': 'models.mediaPreset.aspect.9x16',
  '16:9': 'models.mediaPreset.aspect.16x9',
  '21:9': 'models.mediaPreset.aspect.21x9',
  '9:21': 'models.mediaPreset.aspect.9x21',
  '5:4': 'models.mediaPreset.aspect.5x4',
  '4:5': 'models.mediaPreset.aspect.4x5',
  '2:1': 'models.mediaPreset.aspect.2x1',
  '1:2': 'models.mediaPreset.aspect.1x2'
}

export function imageQualityPresetValues(modelId?: string, declared?: readonly string[]): readonly string[] {
  if (declared?.length) return declared
  const id = modelId?.trim() ?? ''
  if (/^dall-e-2$/i.test(id)) return []
  if (/^dall-e-3$/i.test(id)) return ['standard', 'hd']
  return ['auto', 'low', 'medium', 'high']
}

export function mediaQualityPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  return values.map(value => ({ value, label: value, note: QUALITY_NOTE_KEYS[value] ? t(QUALITY_NOTE_KEYS[value]) : undefined }))
}

export function mediaTextPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  return values.map(value => ({ value, label: value, note: TEXT_NOTE_KEYS[value] ? t(TEXT_NOTE_KEYS[value]) : undefined }))
}

export function mediaAspectNote(value: string): string | undefined {
  if (ASPECT_NOTE_KEYS[value]) return t(ASPECT_NOTE_KEYS[value])
  const pair = mediaAspectPair(value)
  if (!pair) return undefined
  const [width, height] = pair.map(Number)
  return width === height ? t('models.mediaPreset.aspect.1x1')
    : width > height ? t('models.mediaPreset.aspect.landscape')
      : t('models.mediaPreset.aspect.portrait')
}

export function mediaAspectPresets(values: readonly string[]): { value: string; label: string; note?: string }[] {
  return values.map(value => ({ value, label: value, note: mediaAspectNote(value) }))
}

function MediaAspectPreview({ value }: { value: string }): JSX.Element | null {
  const pair = mediaAspectPair(value)
  if (!pair) return null
  const [width, height] = pair.map(Number)
  const scale = 24 / Math.max(width, height)
  return <span className="media-preset-input__aspect" aria-hidden="true"
    style={{ width: `${Math.max(2, width * scale)}px`, height: `${Math.max(2, height * scale)}px` }} />
}

interface MediaPresetInputProps {
  ariaLabel: string
  value: string
  placeholder: string
  disabled: boolean
  presets: readonly { value: string; label: string; note?: string }[]
  problem?: string
  problemId?: string
  maxLength?: number
  clearLabel?: string
  clearButton?: boolean
  placement?: 'up' | 'down'
  onChange: (value: string) => void
  onSubmit?: (event: KeyboardEvent<HTMLInputElement>) => void
}

export function MediaPresetInput({
  ariaLabel, value, placeholder, disabled, presets, problem, problemId, maxLength, clearLabel, clearButton = false, placement, onChange, onSubmit
}: MediaPresetInputProps): JSX.Element {
  const translate = useT()
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const listId = useId()
  const hintId = useId()
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const current = value.trim()
  const options = useMemo(() => {
    const unique = new Map(presets.map(preset => [preset.value, preset]))
    if (current && unique.size) unique.set('', { value: '', label: clearLabel ?? translate('models.mediaPreset.clear') })
    return [...unique.values()]
  }, [presets, current, clearLabel, translate])
  const hasOptions = options.length > 0
  const hasAspectPreview = useMemo(() => options.some(option => Boolean(mediaAspectPair(option.value))), [options])
  const expanded = open && !disabled && hasOptions
  const active = expanded ? options[activeIndex] : undefined
  const selectedIndex = options.findIndex(option => option.value === current)

  useLayoutEffect(() => {
    const panel = list.current
    const item = panel?.children[activeIndex]
    if (!expanded || !panel || !item) return
    const row = item.getBoundingClientRect()
    const top = panel.getBoundingClientRect().top + panel.clientTop
    const bottom = top + panel.clientHeight
    if (row.top < top) panel.scrollTop += row.top - top
    else if (row.bottom > bottom) panel.scrollTop += row.bottom - bottom
  }, [expanded, activeIndex])

  function showOptions(index = selectedIndex): void {
    setActiveIndex(index)
    setOpen(true)
  }

  function choose(next: string): void {
    onChange(next)
    setOpen(false)
    input.current?.focus({ preventScroll: true })
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing || disabled) return
    if (hasOptions && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault()
      const last = options.length - 1
      const down = event.key === 'ArrowDown'
      const first = down ? 0 : last
      if (!expanded) showOptions(selectedIndex >= 0 ? selectedIndex : first)
      else setActiveIndex(index => index < 0 ? first : Math.max(0, Math.min(last, index + (down ? 1 : -1))))
    } else if (expanded && (event.key === 'Enter' || event.key === 'Escape')) {
      event.preventDefault()
      event.stopPropagation()
      if (event.key === 'Enter' && active) choose(active.value)
      else setOpen(false)
    } else if (event.key === 'Tab') {
      setOpen(false)
    } else if (onSubmit) {
      onSubmit(event)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
    }
  }

  return (
    <div className="media-preset-field">
      <Popover
        className="media-preset-input"
        panelClassName="media-preset-input__panel"
        label={translate('models.mediaPreset.popoverLabel', { label: ariaLabel })}
        placement={placement}
        width={260}
        flush
        fitHeight
        restoreFocus={false}
        disabled={disabled}
        open={expanded}
        onOpenChange={setOpen}
        trigger={() => (
          <div className="media-preset-input__control">
            <input
              ref={input}
              className={`field__input sg__input sg__input--wide${hasOptions ? ' media-preset-input__value' : ''}`}
              role={hasOptions ? 'combobox' : undefined}
              aria-label={ariaLabel}
              aria-autocomplete={hasOptions ? 'none' : undefined}
              aria-expanded={hasOptions ? expanded : undefined}
              aria-controls={expanded ? listId : undefined}
              aria-activedescendant={active ? `${listId}-${activeIndex}` : undefined}
              aria-invalid={Boolean(problem || problemId) || undefined}
              aria-describedby={problemId ?? (problem ? hintId : undefined)}
              data-input-unstyled={clearButton ? '' : undefined}
              value={value}
              placeholder={placeholder}
              disabled={disabled}
              maxLength={maxLength}
              autoComplete="off"
              spellCheck={false}
              onClick={event => {
                event.stopPropagation()
                if (hasOptions && !expanded) showOptions()
              }}
              onChange={event => {
                onChange(event.target.value)
                setOpen(false)
              }}
              onBlur={() => setOpen(false)}
              onKeyDown={onKeyDown}
            />
            {clearButton && current ? (
              <button
                type="button"
                className="media-preset-input__toggle media-preset-input__clear"
                aria-label={clearLabel ?? translate('models.mediaPreset.clearAria', { label: ariaLabel })}
                title={clearLabel ?? translate('models.mediaPreset.clearAria', { label: ariaLabel })}
                tabIndex={-1}
                disabled={disabled}
                onMouseDown={event => event.preventDefault()}
                onClick={event => {
                  event.stopPropagation()
                  onChange('')
                  setOpen(false)
                }}
              >
                <Icon name="close" size={12} />
              </button>
            ) : hasOptions && (
              <button
                type="button"
                className="media-preset-input__toggle"
                aria-label={translate('models.mediaPreset.toggleAria', { label: ariaLabel })}
                aria-haspopup="listbox"
                aria-expanded={expanded}
                aria-controls={expanded ? listId : undefined}
                tabIndex={-1}
                disabled={disabled}
                onMouseDown={event => event.preventDefault()}
                onClick={event => {
                  event.stopPropagation()
                  input.current?.focus({ preventScroll: true })
                  if (expanded) setOpen(false)
                  else showOptions()
                }}
              >
                <Icon name="chevron" size={16} />
              </button>
            )}
          </div>
        )}
      >
        <div ref={list} id={listId} className="select__panel" role="listbox" aria-label={translate('models.mediaPreset.popoverLabel', { label: ariaLabel })} aria-hidden={!expanded || undefined}>
          {options.map((option, index) => (
            <button
              key={option.value}
              id={`${listId}-${index}`}
              type="button"
              role="option"
              aria-selected={index === selectedIndex}
              tabIndex={-1}
              className={`select__item${index === activeIndex ? ' is-highlight' : ''}`}
              onMouseDown={event => event.preventDefault()}
              onMouseEnter={() => setActiveIndex(index)}
              onClick={() => choose(option.value)}
            >
              <span className="select__item-head media-preset-input__option">
                {hasAspectPreview && <span className="media-preset-input__aspect-slot" aria-hidden="true">
                  {option.value !== '' ? <MediaAspectPreview value={option.value} /> : null}
                </span>}
                <span className="media-preset-input__option-value">{option.label}</span>
                {option.note && <span className="media-preset-input__option-note">{option.note}</span>}
                <span className="media-preset-input__check-slot">
                  {index === selectedIndex ? <Icon name="check" size={16} className="select__check" /> : null}
                </span>
              </span>
            </button>
          ))}
        </div>
      </Popover>
      {problem && <div id={hintId} className="field__hint media-preset-input__error">{problem}</div>}
    </div>
  )
}
