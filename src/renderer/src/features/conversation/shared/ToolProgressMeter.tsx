import type { JSX } from 'react'
import type { ToolProgressInfo } from '../tool-progress'

/** Compact determinate or indeterminate progress bar for active batch and query tools. */
export function ToolProgressMeter({
  progress,
  className,
  decorative = false
}: {
  progress: ToolProgressInfo
  className?: string
  /** Set true inside <button> headers that already carry the status text in aria-label. */
  decorative?: boolean
}): JSX.Element {
  const determinate = progress.kind === 'determinate'
  return (
    <span
      className={`work-progress-meter${determinate ? ' work-progress-meter--determinate' : ' work-progress-meter--indeterminate'}${className ? ` ${className}` : ''}`}
      data-progress-kind={progress.kind}
      data-progress-processed={determinate ? String(progress.processed) : undefined}
      data-progress-total={determinate ? String(progress.total) : undefined}
      aria-hidden={decorative ? 'true' : undefined}
      role={decorative ? undefined : 'progressbar'}
      aria-label={decorative ? undefined : progress.ariaLabel}
      aria-valuemin={decorative ? undefined : 0}
      aria-valuemax={decorative || !determinate ? undefined : progress.total}
      aria-valuenow={decorative || !determinate ? undefined : progress.processed}
    >
      <span
        className="work-progress-meter__fill"
        style={determinate ? { transform: `scaleX(${progress.ratio})` } : undefined}
      />
    </span>
  )
}
