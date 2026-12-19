// Optional smoke test. Resolve qa dependencies from the invoking directory only.
// npm install --no-save @sparticuz/chromium@138.0.2 playwright-core@1.53.2
// node /path/to/forge-playbooks/qa/browser.mjs
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {assess} from '../src/domains/ui.mjs'
import {observeWeb} from '../src/domains/ui-probe.mjs'
import example from '../examples/ui.json' with {type:'json'}
const require = createRequire(join(process.cwd(), 'package.json'))
const {chromium} = require('playwright-core')
const binary = require('@sparticuz/chromium')
const template = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Draft</title>
<style>
*{box-sizing:border-box}body{background:#fff;color:#141414;font:16px/1.75 sans-serif;margin:0}
main{max-width:45rem;padding:24px;margin:auto}
label,input,button,output{display:block;font:inherit;margin-block:12px}
input{width:100%;padding:6px;border:2px solid #666}
button{background:#003eba;color:white;border:0;min-height:48px;padding:8px 16px}
:focus-visible{outline:3px solid black;outline-offset:3px;box-shadow:0 0 0 3px #ffe100}
</style>
<main>
<h1>Draft</h1>
<p>Enter a document title before saving your changes.</p>
<form><label for="title">Document title</label>
<input id="title" aria-describedby="error">
<div id="error"></div>
<button type="submit">Save draft</button>
</form><output></output></main>
<script>
(()=>{
const field=document.querySelector('input')
document.querySelector('form').onsubmit=event=>{
 event.preventDefault()
 const invalid=!field.value.trim()
 document.querySelector('#error').textContent=invalid?'* Enter a document title.':''
 field.setAttribute('aria-invalid',String(invalid))
 if(invalid){field.focus();return}
 document.querySelector('output').textContent='Saved '+field.value
}
})()
</script></html>`
const browser = await chromium.launch({executablePath:await binary.executablePath(),args:binary.args,headless:true})
const requests = []
try {
  const context = await browser.newContext({offline:true,serviceWorkers:'block'})
  await context.route('**/*',route=>{requests.push(route.request().url());return route.abort()})
  const page = await context.newPage()
  page.setDefaultTimeout(4000)
  for (const viewport of [{width:1366,height:900},{width:390,height:844}]) {
    await page.setViewportSize(viewport)
    await page.setContent(template)
    const submit = page.getByRole('button',{name:'Save draft'})
    const input = page.getByRole('textbox',{name:'Document title'})
    await submit.click()
    assert.equal(await input.getAttribute('aria-invalid'),'true')
    assert.equal(await page.locator('#error').textContent(),'* Enter a document title.')
    assert.equal(await input.evaluate(el=>el===document.activeElement),true)
    await input.fill('Draft 01')
    await page.keyboard.press('Tab')
    assert.equal(await submit.evaluate(el=>el.matches(':focus-visible') && getComputedStyle(el).outlineStyle==='solid'),true)
    await page.keyboard.press('Enter')
    assert.equal(await page.locator('output').textContent(),'Saved Draft 01')
    assert.equal(await page.locator('#error').textContent(),'')
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)

    // Only the measurements and above browser checks are live. Manual review rows are synthetic.
    const read = () => page.evaluate(observeWeb,{build:example.build,trace:'chromium-'+viewport.width,
      selectors:{target:'button',boundary:'input',reading:'p',text:'label, button'}})
    const web = await read()
    assert.equal(web.samples.length,5)
    assert.deepEqual(assess({...example,web}).findings,[])
    const zoom = await page.addStyleTag({content:'body{font-size:32px}'})
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
    assert.deepEqual(assess({...example,web:await read()}).findings,[])
    await zoom.evaluate(el=>el.remove())
    await page.addStyleTag({content:'button{background:#fff;color:#bbb;padding:0;min-height:0;height:30px}'})
    const broken = assess({...example,web:await read()})
    assert.deepEqual(broken.findings.map(f=>[f.code,f.severity]).sort(),[['UI_TARGET','fail'],['UI_TEXT','fail']])
    console.log(JSON.stringify({browser:browser.version(),viewport,synthetic:true,device:false,
      checks:['validation','focus','keyboard-submit','layout','double-text','DADS-measurements'],
      detected:broken.findings.map(f=>f.code)}))
  }
  assert.deepEqual(requests,[])
  console.log('PASS: desktop and narrow Chromium viewports, offline, no physical-device claim')
} finally {
  await browser.close()
}
