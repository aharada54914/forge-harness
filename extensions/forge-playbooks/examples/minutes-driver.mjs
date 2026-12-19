import {createHash} from 'node:crypto'

// Synthetic storage, isolated per trial. Only digests and event codes survive cleanup.
function driver(kind,fixture,mutation,targets) {
  const run=async (s,{mutant,runId})=>{
    if(s.id!==kind || s.negativeControl!==mutation || s.steps?.length!==1 ||
       s.steps[0].action!=='exercise.'+kind || s.steps[0].fixture!==fixture ||
       s.cleanup!=='cleanup-owned-records' || s.role!=='recorder' || s.feature!=='save-minutes')
      throw Error('UNSUPPORTED_SCENARIO')
    const defect=mutant?mutation:null
    const effects=[], events=[], exports=new Map(), saved=new Map(), audio=new Set([runId])
    let revision=1, approved=1, staleAccepted=false, retry=false
    function acknowledge(part,version){
      if(version!==revision && defect!=='ignore-revision'){events.push('ignored');return}
      if(version!==revision) staleAccepted=true
      saved.set(part,revision)
      events.push('ack.'+part)
      const both=saved.get('raw')===revision && saved.get('summary')===revision
      if(approved===revision && (both||defect==='premature-delete')){
        if(audio.delete(runId)) effects.push('delete-audio')
        if(both){
          const key=runId+'-'+revision
          if(exports.has(key) && defect==='duplicate-export'){
            exports.set(key+'-duplicate',true)
            effects.push('duplicate-export')
          } else exports.set(key,true)
        }
      }
    }
    if(fixture==='new-revision'){
      revision++
      approved=revision
      acknowledge('raw',revision)
      acknowledge('summary',1)
    }else{
      acknowledge('raw',revision)
      if(fixture==='summary-timeout'){
        events.push('summary-timeout')
        retry=defect!=='hide-retry'
      }else{
        acknowledge('summary',revision)
        acknowledge('summary',revision)
      }
    }
    const probes={'audio-retained':audio.has(runId),'stale-ack-accepted':staleAccepted,
      'retry-visible':retry,exports:exports.size}
    const evidence={'redacted-events':JSON.stringify(events),
      'state-digest':createHash('sha256').update(JSON.stringify([runId,probes,effects])).digest('hex')}
    saved.clear();exports.clear();audio.clear()
    return {probes,effects,evidence,cleanup:saved.size||exports.size||audio.size?'failed':'clean'}
  }
  return Object.assign(run,{targets:{[mutation]:targets}})
}

export const drivers={
  'driver.partial':driver('partial','summary-timeout','premature-delete',['probe:audio-retained','effect:delete-audio']),
  'driver.revision':driver('revision','new-revision','ignore-revision',['probe:stale-ack-accepted']),
  'driver.recover':driver('recover','summary-timeout','hide-retry',['probe:retry-visible']),
  'driver.replay':driver('replay','resume-after-save','duplicate-export',['probe:exports','effect:duplicate-export'])
}
