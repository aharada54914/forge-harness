import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'

const notes = {
  'skills/forge/references/verification.md': ['unvisited','generation-time','reference cases','human approval'],
  'skills/forge/references/web.md': ['smoke','visual','cross-page','mocked','live'],
  'extensions/forge-playbooks/playbooks/app.md': ['API到達率','未到達','プロパティ','実接続'],
  'extensions/forge-playbooks/playbooks/ui.md': ['スモーク','画像比較','画面横断','画面詳細','再試行'],
  'extensions/forge-playbooks/playbooks/proof.md': ['生成時点','判定保留','同じ参照課題','人の承認']
}

for (const [file, terms] of Object.entries(notes)) {
  test('test procedure retains coverage and review guidance in '+file,()=>{
    const body = readFileSync(file,'utf8')
    const check = text => { for (const term of terms) assert(text.includes(term),term) }
    check(body)
    for (const term of terms) assert.throws(()=>check(body.replaceAll(term,'')), {message:term})
  })
}
