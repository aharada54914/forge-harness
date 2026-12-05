import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { canonicalizeJcs } from '../../src/pure/jcs.ts';
import { computeDomainContentSha256, type DomainGraph } from '../../src/packs/ddd.ts';
import { parseYaml } from '../../src/packs/yaml.ts';

const role = process.argv[2];
const graph = parseYaml(readFileSync('domain/domain.yaml','utf8')) as DomainGraph;
const context = graph.contexts.find(item => item.id === 'ordering');
assert.ok(context);
if (role === 'domain-reviewer-a') {
  assert.ok(context.aggregates?.some(a => a.id === 'order' && a.root === 'Order' && a.invariants.some(i => i.includes('positive whole numbers'))));
  assert.ok(graph.concepts?.some(c => c.context_id === context.id && c.id === 'quantity'));
} else {
  assert.equal(role,'domain-reviewer-b');
  const states = graph.state_machines?.find(s => s.aggregate_id === 'order');
  assert.ok(states);
  assert.equal(states.initial,'Open');
  assert.deepEqual(states.transitions.map(t => [t.from,t.event,t.to]), [['Open','OrderConfirmed','Confirmed'],['Confirmed','OrderCompleted','Completed']]);
  assert.ok(states.transitions.every(t => context.events?.includes(t.event)));
  assert.equal(states.formal_verification,'required');
}
const {publicKey, privateKey} = generateKeyPairSync('ed25519');
const payload = {role,repository:realpathSync('.'),actor:role,run_id:randomUUID(),read_only:true,verdict:'PASS',content_sha256:computeDomainContentSha256(graph)};
const signature = sign(null,Buffer.from(canonicalizeJcs(payload)),privateKey).toString('base64');
console.log(JSON.stringify({publicKey:publicKey.export({format:'pem',type:'spki'}),receipt:{...payload,signature}}));
