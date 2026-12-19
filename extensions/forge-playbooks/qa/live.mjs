// Run with CHROME_BIN=/path/to/chrome node qa/live.mjs. Loopback and throwaway data only.
import {strict as assert} from 'node:assert'
import {createServer} from 'node:http'
import {once} from 'node:events'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {chromium} from 'playwright-core'
import {assess} from '../src/index.mjs'
import {observeWeb} from '../src/domains/ui-probe.mjs'

const html = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>議事録</title><style>
body{background:white;color:#141414;font:16px/1.75 sans-serif}
input,button{box-sizing:border-box;display:block;font:inherit;min-height:48px;margin:16px 0}
input{width:100%;border:2px solid #666}button{background:#003eba;color:white;padding:8px 16px}
</style><h1>議事録</h1><form><label for="title">件名</label><input id="title" required>
<button>保存</button></form><output role="status"></output>
<script>
document.querySelector('form').onsubmit=async e=>{
  e.preventDefault()
  const response=await fetch('/notes',{method:'POST',headers:{'x-test-role':'editor'},
    body:document.querySelector('input').value})
  document.querySelector('output').textContent=response.ok?'保存しました':'保存できません'
}
</script></html>`
const dir=mkdtempSync(join(tmpdir(),'forge-live-'))
let db,server,browser,base
const count=()=>db.prepare('SELECT count(*) n FROM notes').get().n
async function start(){
  db=new DatabaseSync(join(dir,'notes.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, title TEXT NOT NULL)')
  server=createServer(async (req,res)=>{
    if(req.url==='/' && req.method==='GET')return res.writeHead(200,{'content-type':'text/html'}).end(html)
    if(req.url!=='/notes')return res.writeHead(404).end()
    if(req.method==='GET')return res.end(JSON.stringify(db.prepare('SELECT id,title FROM notes').all()))
    if(req.method!=='POST'||req.headers['x-test-role']!=='editor')return res.writeHead(403).end()
    let title=''
    for await (const part of req)title+=part
    if(!title.trim())return res.writeHead(400).end()
    // One logical request. Retry must preserve the original payload.
    const row=db.prepare('INSERT INTO notes(id,title) VALUES(1,?) ON CONFLICT DO NOTHING').run(title)
    if(db.prepare('SELECT title FROM notes WHERE id=1').get().title!==title)return res.writeHead(409).end()
    if(req.headers['x-test-drop'])return res.destroy()
    res.writeHead(row.changes?201:200).end(JSON.stringify({id:1}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  base='http://127.0.0.1:'+server.address().port
}
async function stop(){
  if(server?.listening){
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
  if(db?.isOpen)db.close()
}
const post=(body,role='editor',extra={})=>fetch(base+'/notes',{method:'POST',body,headers:{'x-test-role':role,...extra}})
const read=async()=> (await fetch(base+'/notes')).json()
try {
  await start()
  const denied=await post('denied','viewer')
  const before=count()
  assert.equal(before,0)
  browser=await chromium.launch({executablePath:process.env.CHROME_BIN,headless:true})
  const page=await browser.newPage({viewport:{width:390,height:844}})
  page.setDefaultTimeout(8000)
  await page.goto(base)
  await page.getByRole('button').click()
  assert.equal(await page.locator('input:invalid').count(),1)
  assert.equal(count(),0)
  await page.getByLabel('件名').fill('test-01')
  await page.keyboard.press('Tab')
  const saving=page.waitForResponse(base+'/notes')
  await page.keyboard.press('Enter')
  const response=await saving
  await page.getByText('保存しました').waitFor()
  const after=count()
  const contract={operation:{method:'POST',path:'/notes',allowedRoles:['editor'],external:false,
      transitions:[['empty','saved']],responseFields:{id:'integer'}},
    cases:[{id:'deny',role:'viewer',status:403,from:'empty',to:'empty',effects:0},
      {id:'save',role:'editor',status:201,from:'empty',to:'saved',effects:0}],
    observations:[{id:'deny',role:'viewer',status:denied.status,states:['empty',before?'saved':'empty'],writes:before,effects:0,events:[]},
      {id:'save',role:'editor',status:response.status(),body:await response.json(),states:['empty',after?'saved':'empty'],writes:after-before,effects:0,events:[]}]}
  const app=assess('app',contract)
  assert.equal(app.status,'PASS',JSON.stringify(app))
  const web=await page.evaluate(observeWeb,{build:'live',trace:'save',selectors:{target:'button',boundary:'input',text:'button'}})
  assert.equal(web.samples.length,3)
  const ui=assess('ui',{platform:'web',build:'live',components:['input-text','button'],web,requiredDevices:['phone']})
  assert.equal(ui.status,'BLOCKED')
  assert.ok(ui.findings.some(f=>f.code==='UI_DEVICE'))
  assert.ok(!ui.findings.some(f=>f.severity==='fail'))
  assert.deepEqual(await read(),[{id:1,title:'test-01'}])
  const retries=await Promise.all(Array.from({length:8},()=>post('test-01')))
  assert.ok(retries.every(r=>r.status===200))
  assert.equal((await post('changed')).status,409)
  db.exec('ALTER TABLE notes ADD COLUMN revision INTEGER NOT NULL DEFAULT 1')
  await stop()
  await start()
  assert.deepEqual(await read(),[{id:1,title:'test-01'}])
  assert.equal(db.prepare('SELECT revision FROM notes').get().revision,1)
  db.exec('DELETE FROM notes')
  await assert.rejects(post('lost-reply','editor',{'x-test-drop':'yes'}),/fetch failed/)
  assert.deepEqual(await read(),[{id:1,title:'lost-reply'}])
  console.log(JSON.stringify({browser:browser.version(),app:app.status,ui:ui.status,device:false,
    web:web.samples,denied:denied.status,saved:response.status(),retries:retries.length,
    afterRestart:'read back',lostResponse:'committed',rows:count()}))
}finally{
  try{await browser?.close()}finally{await stop();rmSync(dir,{recursive:true,force:true})}
}
