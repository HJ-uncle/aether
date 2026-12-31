import { getMemoryDb } from './db.js'
import { normalizeContext, scoped } from './scope.js'
import type { MemoryContext, MemoryScope } from './types.js'

export class MemoryConsolidator {
  private timer: NodeJS.Timeout | null = null

  startDaemon(tenantOrContext: string | MemoryContext = 'default', scope: MemoryScope = 'global', sessionId = '') {
    if (this.timer) clearTimeout(this.timer)
    const runAndSchedule = async () => {
      try { await this.runConsolidation(tenantOrContext, scope, sessionId) } catch (err) { console.error('[Memory] Daemon consolidation failed:', err) }
      const intervalHours = parseInt(process.env.MEMORY_CONSOLIDATION_INTERVAL_HOURS || '24', 10)
      const delay = (isNaN(intervalHours) || intervalHours <= 0 ? 1 : intervalHours) * 60 * 60 * 1000
      this.timer = setTimeout(runAndSchedule, delay)
    }
    this.timer = setTimeout(runAndSchedule, 60 * 1000)
  }

  stopDaemon() { if (this.timer) { clearTimeout(this.timer); this.timer = null } }

  async runConsolidation(tenantOrContext: string | MemoryContext = 'default', scope: MemoryScope = 'global', sessionId = '') {
    if (process.env.ENABLE_LONG_TERM_MEMORY === 'false') return
    const ctx = normalizeContext(typeof tenantOrContext === 'string' ? { tenantId: tenantOrContext, scope, sessionId } : tenantOrContext)
    const s = scoped('', ctx)
    const where = `${s.sql} AND origin<>'explicit'`
    const db = getMemoryDb()
    console.log(`[Memory] Starting consolidation for tenant: ${ctx.tenantId}, scope: ${ctx.scope}...`)
    try {
      // last_strength_update is the checkpoint for decay.  Using last_accessed
      // repeatedly would subtract the same elapsed period on every run.
      await db.execute({
        sql: `UPDATE memory_nodes SET strength=MAX(0, strength - decay_rate * (CAST((unixepoch() - last_strength_update) AS REAL) / 86400.0)), last_strength_update=unixepoch() WHERE ${where}`,
        args: s.args,
      })
      const threshold = parseFloat(process.env.MEMORY_DECAY_THRESHOLD || '0.05'); const safeThreshold = isNaN(threshold) ? 0.05 : threshold
      const weakNodes = await db.execute({
        sql: `SELECT COUNT(*) AS count FROM memory_nodes WHERE ${where} AND strength<=? AND type NOT IN ('preference','decision')`,
        args: [...s.args, safeThreshold],
      })
      const count = Number(weakNodes.rows[0].count)
      if (count > 0) console.log(`[Memory] Found ${count} weak memories that could be forgotten.`)
      console.log('[Memory] Consolidation completed successfully.')
    } catch (e) { console.error('[Memory] Consolidation failed:', e) }
  }
}
