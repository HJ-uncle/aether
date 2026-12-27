
import type { CronAutomationRun } from '@shared/automation'

const EVENT = 'aether:open-automation'
const RUN_EVENT = 'aether:open-automation-run'
const AGENTS_EVENT = 'aether:open-automation-agents'

export function openAutomationEditor(jobId: string): void {
  window.dispatchEvent(new CustomEvent(EVENT, { detail: { jobId } }))
}
export function subscribeAutomationEditor(listener: (jobId: string) => void): () => void {
  const handle = (event: Event): void => {
    const detail: unknown = (event as CustomEvent).detail
    if (detail && typeof detail === 'object' && 'jobId' in detail && typeof detail.jobId === 'string') listener(detail.jobId)
  }
  window.addEventListener(EVENT, handle)
  return () => window.removeEventListener(EVENT, handle)
}

export function openAutomationRunInApp(run: CronAutomationRun): void {
  window.dispatchEvent(new CustomEvent(RUN_EVENT, { detail: { run } }))
}
export function subscribeAutomationRun(listener: (run: CronAutomationRun) => void): () => void {
  const handle = (event: Event): void => {
    const detail: unknown = (event as CustomEvent).detail
    if (detail && typeof detail === 'object' && 'run' in detail && detail.run && typeof detail.run === 'object') {
      listener(detail.run as CronAutomationRun)
    }
  }
  window.addEventListener(RUN_EVENT, handle)
  return () => window.removeEventListener(RUN_EVENT, handle)
}

export function openAutomationAgents(): void {
  window.dispatchEvent(new CustomEvent(AGENTS_EVENT))
}
export function subscribeAutomationAgents(listener: () => void): () => void {
  const handle = (): void => { listener() }
  window.addEventListener(AGENTS_EVENT, handle)
  return () => window.removeEventListener(AGENTS_EVENT, handle)
}
