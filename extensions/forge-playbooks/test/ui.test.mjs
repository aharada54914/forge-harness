import test from 'node:test'
import assert from 'node:assert/strict'
import {runInNewContext} from 'node:vm'
import {assess,detect,contrast,resolveComponents} from '../src/domains/ui.mjs'
import {observeWeb} from '../src/domains/ui-probe.mjs'
import example from '../examples/ui.json' with {type:'json'}
import policy from '../profiles/dads-policy.json' with {type:'json'}
import components from '../profiles/dads-components.json' with {type:'json'}

const fixture=()=>structuredClone(example)
const verify=(input,code,severity)=>assert.ok(assess(input).findings.some(x=>x.code===code&&x.severity===severity),code)
test('ui routes frontend paths, Power Apps and Japanese language',()=>{
  assert.ok(detect({paths:['src/a.tsx']}))
  assert.ok(detect({paths:['src\\Edit.pa.yaml']}))
  assert.ok(detect({goal:'保存ボタンの文言'}))
  assert.equal(detect({paths:['jobs/process.ts'],goal:'queue retry'}),false)
})
test('ui checks only applicable DADS rules and cannot skip the review',()=>{
  const x=fixture()
  assert.deepEqual(assess(x).findings,[])
  assert.equal(assess(x).metrics.dads,'2.18.4')
  x.components=Object.keys(components.dependencies)
  assert.deepEqual(assess(x).metrics.requiredRules.sort(),policy.rules.map(r=>r.id).sort())
  verify(x,'UI_REVIEW','blocked')
  assert.deepEqual(resolveComponents(['mega-menu','menu-list']),['mega-menu','horizontal-menu','link','menu-list'])
  x.components=['__proto__']
  verify(x,'UI_COMPONENT','blocked')
})
test('ui contrast refuses to guess and compares unrounded ratios',()=>{
  assert.equal(contrast('#FFFfFF','#000000'),21)
  assert.equal(contrast('#ffffff','#ffffffff'),null)
  const x=fixture()
  x.web.samples[0].fg='#777777'
  verify(x,'UI_TEXT','fail')
  x.web.samples[0].fg=null
  verify(x,'UI_TEXT','blocked')
})
for(const [code,edit,status='fail'] of [
  ['TARGET',x=>x.web.samples[3].width=43.9],
  ['BOUNDARY',x=>x.web.samples[2].fg='#959595'],
  ['LEADING',x=>x.web.samples[0].linePx=23.9],
  ['BODY',x=>x.web.samples[1].px=14,'warn'],
  ['MEASURE',x=>x.web.samples=[],'blocked'],
  ['REVIEW_FOCUS',x=>x.reviews.find(r=>r.id==='focus').passed=false],
  ['REVIEW',x=>x.reviews[0].build='old','blocked'],
  ['STATE_MISSING',x=>x.flow.states.pop(),'blocked'],
  ['READBACK',x=>x.flow.readBack=false],
  ['ORDER',x=>x.flow.order=false]
]) test('ui '+code,()=>{const x=fixture();edit(x);verify(x,'UI_'+code,status)})
test('ui physical evidence must match target, task, platform and build',()=>{
  const x=fixture()
  x.requiredDevices=['phone']
  const row={id:'phone',platform:x.platform,os:'test-os',build:x.build,trace:'fixture',task:x.flow.task,physical:true,passed:true}
  for(const mismatch of [{id:'other'},{physical:false},{platform:'powerapps'},{task:'other'},{build:'old'},{trace:''}]){
    x.devices=[{...row,...mismatch}]
    verify(x,'UI_DEVICE','blocked')
  }
  x.devices=[{...row,passed:false}]
  verify(x,'UI_DEVICE_TASK','fail')
  x.devices=[row]
  assert.deepEqual(assess(x).findings,[])
})
test('ui Power Apps requires physical device and platform checks instead of CSS',()=>{
  const x=fixture()
  x.platform='powerapps'
  verify(x,'UI_DEVICE_LIST','blocked')
  verify(x,'UI_REVIEW','blocked')
  const ids=assess(x).metrics.requiredRules
  x.reviews=ids.map(id=>({id,passed:true,build:x.build,trace:'powerapps-review'}))
  x.requiredDevices=['test-device']
  x.devices=[{id:'test-device',os:'test-os',physical:true,platform:x.platform,build:x.build,trace:'demo',passed:true,task:x.flow.task}]
  delete x.web
  assert.deepEqual(assess(x).findings,[])
})
test('ui incomplete reports do not pass',()=>{
  for(const v of [undefined,null,1,{},[],{reviews:[null],web:{samples:[null]}}])assert.ok(assess(v).findings.length)
})
test('ui browser function can be serialized, treats gradients as unresolved and omits user text',()=>{
  const node={privateText:'sensitive',getBoundingClientRect:()=>({width:100,height:44})}
  const style={backgroundColor:'rgb(255, 255, 255)',color:'rgb(0, 0, 0)',fontSize:'16px',lineHeight:'24px',
    visibility:'visible',backgroundImage:'none',opacity:'1',filter:'none',mixBlendMode:'normal'}
  const probe=runInNewContext('('+observeWeb.toString()+')',{document:{querySelectorAll:q=>q==='.none'?[]:[node]},getComputedStyle:()=>style})
  const snapshot=()=>probe({build:'test',trace:'demo',selectors:{reading:'p',target:'button',boundary:'.none'}})
  assert.equal(snapshot().samples[0].bg,'#ffffff')
  assert.equal(snapshot().samples[1].height,44)
  assert.equal(snapshot().samples[2].fg,undefined)
  assert.ok(!JSON.stringify(snapshot()).includes('sensitive'))
  style.backgroundImage='linear-gradient(white, black)'
  assert.equal(snapshot().samples[0].bg,null)
})
