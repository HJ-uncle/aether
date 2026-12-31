// Persisted deadline configuration is measured from admission, not each HTTP attachment.
import {describe,it,expect,vi} from 'vitest'
import {dispatchCronRun,stopCronDeadlineTimers} from '../cron-dispatch.js'
import {rootRunStore} from '../../storage/root-runs/index.js'
import {DEFAULT_UNATTENDED_WAITING_TIMEOUT_SECONDS,UNATTENDED_WAITING_TIMEOUT_REASON} from '../../storage/cron/runs.js'
import {cronFixture} from './cron-v2-fixture.js'
const fixture=cronFixture()
describe('Cron persistent deadline contract',()=>{
  it.each([undefined,null,0])('leaves timeout %s unlimited without synthesizing an AbortSignal deadline',async timeoutSeconds=>{
    const run=await fixture.claim({timeoutSeconds});const timeout=vi.spyOn(AbortSignal,'timeout');let delivered:Record<string,unknown>|undefined
    vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
      delivered=JSON.parse(String(init?.body));const root=await fixture.admit(run,delivered!)
      await rootRunStore.update('default',root.runId,{status:'succeeded'})
      return new Response('data: '+JSON.stringify({run:{runId:root.runId,sessionId:run.sessionId,status:'succeeded'}})+'\n\n')
    })
    expect(await dispatchCronRun(run)).toMatchObject({status:'succeeded',deadlineAt:undefined})
    expect(timeout).not.toHaveBeenCalled();expect(delivered?.cronTimeoutSeconds).toBe(timeoutSeconds??null)
  })
  it('persists a deadline beyond 24 hours without overflowing Node timers into immediate cancellation',async()=>{
    const run=await fixture.claim({timeoutSeconds:2_147_484,configuration:{version:2,schedule:{kind:'interval',everyMinutes:1,anchorAt:Math.floor(Date.now()/60000)*60000},target:{kind:'session',sessionId:'reused-timeout-session'},notificationPolicy:'all_runs',toolProfile:'general'}});let rootId=''
    const send=vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
      rootId=(await fixture.admit(run,JSON.parse(String(init?.body)))).runId
      await rootRunStore.pending('default',rootId,{requestId:'wait',kind:'ask',toolCallId:'wait',toolName:'ask_user',args:{}})
      return new Response('data: '+JSON.stringify({run:{runId:rootId,sessionId:run.sessionId,status:'waiting'}})+'\n\n')
    })
    const result=await dispatchCronRun(run);const root=await rootRunStore.get('default',rootId)
    expect(result).toMatchObject({status:'waiting',deadlineAt:root!.createdAt+2_147_484_000})
    await new Promise(resolve=>setImmediate(resolve));expect(send).toHaveBeenCalledTimes(1)
    stopCronDeadlineTimers()
  })
  it('caps unattended waiting runs at 30 minutes by default, does not slide on re-projection, and restores original deadline when resumed',async()=>{
    const before=Date.now()
    const run=await fixture.claim({timeoutSeconds:null});let rootId=''
    vi.spyOn(globalThis,'fetch').mockImplementation(async(_url,init)=>{
      rootId=(await fixture.admit(run,JSON.parse(String(init?.body)))).runId
      await rootRunStore.pending('default',rootId,{requestId:'wait-1',kind:'permission',toolCallId:'wait-1',toolName:'execute_cmd',args:{}})
      return new Response('data: '+JSON.stringify({run:{runId:rootId,sessionId:run.sessionId,status:'waiting'}})+'\n\n')
    })
    const waiting=await dispatchCronRun(run)
    const expectedMin=before+DEFAULT_UNATTENDED_WAITING_TIMEOUT_SECONDS*1000
    expect(waiting?.status).toBe('waiting')
    expect(waiting?.deadlineAt).toBeGreaterThanOrEqual(expectedMin)
    expect(waiting?.deadlineAt).toBeLessThanOrEqual(Date.now()+DEFAULT_UNATTENDED_WAITING_TIMEOUT_SECONDS*1000)

    // Re-projecting the same waiting run must preserve the original waiting deadline.
    const rootWaiting=await rootRunStore.get('default',rootId)
    const reprojected=await fixture.runs.project('default',rootRunStore.public(rootWaiting!))
    expect(reprojected?.deadlineAt).toBe(waiting?.deadlineAt)

    // Resuming back to running clears the temporary waiting cap when no job timeoutSeconds was set.
    const resumed=await rootRunStore.update('default',rootId,{status:'running'})
    const afterResume=await fixture.runs.project('default',resumed!)
    expect(afterResume).toMatchObject({status:'running',deadlineAt:undefined})
    stopCronDeadlineTimers()
  })
  it('cancels an expired unattended waiting run with a readable timeout reason and keeps it unarchived',async()=>{
    vi.stubEnv('AETHER_CRON_WAITING_TIMEOUT_SECONDS','1')
    const run=await fixture.claim({timeoutSeconds:null,configuration:{version:2,schedule:{kind:'interval',everyMinutes:1,anchorAt:Math.floor(Date.now()/60000)*60000},target:{kind:'standalone'},notificationPolicy:'all_runs',autoArchive:true,toolProfile:'general'}})
    let rootId='';let cancelReason:string|undefined
    vi.spyOn(globalThis,'fetch').mockImplementation(async(url,init)=>{
      if(String(url).endsWith('/api/v1/chat/cancel')){
        const body=JSON.parse(String(init?.body)) as {reason?:string}
        cancelReason=body.reason
        await rootRunStore.update('default',rootId,{status:'cancelled',stopReason:body.reason})
        return new Response(JSON.stringify({code:200}),{headers:{'Content-Type':'application/json'}})
      }
      rootId=(await fixture.admit(run,JSON.parse(String(init?.body)))).runId
      await rootRunStore.pending('default',rootId,{requestId:'wait-exp',kind:'permission',toolCallId:'wait-exp',toolName:'execute_cmd',args:{}})
      return new Response('data: '+JSON.stringify({run:{runId:rootId,sessionId:run.sessionId,status:'waiting'}})+'\n\n')
    })
    const waiting=await dispatchCronRun(run)
    expect(waiting?.status).toBe('waiting')
    await vi.waitFor(async()=>{
      const settled=await fixture.runs.get('default',run.id)
      expect(settled?.status).toBe('cancelled')
    },{timeout:3000})
    const settled=await fixture.runs.get('default',run.id)
    expect(cancelReason).toBe(UNATTENDED_WAITING_TIMEOUT_REASON)
    expect(settled?.reason).toBe(UNATTENDED_WAITING_TIMEOUT_REASON)
    expect(settled?.archivedAt).toBeUndefined()
    stopCronDeadlineTimers()
  })
})
