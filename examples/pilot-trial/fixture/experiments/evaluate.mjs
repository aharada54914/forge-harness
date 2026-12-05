import { readFileSync } from 'node:fs';
import { totalCents } from '../src/order.ts';

const [phase, method] = process.argv.slice(2);
if (!['gate','spec'].includes(phase) || !['examples','properties'].includes(method)) throw Error('Unknown evaluator');
const role = `${phase === 'spec' ? 'spec-reviewer' : 'gate-evaluator'}-${method === 'examples' ? 'a' : 'b'}`;
if (role !== process.env.FORGE_EVALUATOR_ROLE) throw Error('Reviewer role mismatch');
const read = path => readFileSync(path,'utf8');
const spec = JSON.parse(read('experiments/pricing-spec.json'));
const model = read('domain/domain.yaml');
const suite = read(spec.test);
const fields = spec.fields.includes('quantity') && spec.fields.includes('unitPriceCents');
let checked;
if (phase === 'spec') {
  const examplesAgree = spec.examples.every(e => e.total === e.lines.reduce((n,line) => n + line.quantity * line.unitPriceCents,0));
  const boundary = spec.quantity.integer && spec.quantity.min === 1 && spec.unitPriceCents.min === 0;
  checked = method === 'examples' ? [
    examplesAgree && spec.examples.length >= 2, fields && boundary,
    suite.includes(spec.publicApi) && suite.includes('745'), spec.invalid === 'RangeError',
    spec.scope.length === 1 && spec.scope.includes('ordering'), model.includes('positive whole numbers')
  ] : [
    spec.requirement.includes('every unit') && spec.examples.some(e => e.lines.some(l => l.quantity > 1)),
    spec.emptyTotal === 0 && examplesAgree, suite.includes('assert.throws') && suite.includes('quantity: 0'),
    boundary && fields, spec.publicApi === 'totalCents', spec.scope.every(c => model.includes('id: ' + c))
  ];
} else {
  const rejects = line => { try { totalCents([line]); } catch (e) { return e instanceof RangeError; } return false; };
  checked = method === 'examples' ? [
    spec.examples.every(e => totalCents(e.lines) === e.total), totalCents([]) === 0,
    rejects({unitPriceCents:1, quantity:0}), rejects({unitPriceCents:-1, quantity:1}),
    model.includes('Verified-Locked') && fields
  ] : [
    Array.from({length:20},(_,i) => i+1).every(q => totalCents([{unitPriceCents:17,quantity:q}]) === q*17),
    totalCents([{unitPriceCents:33,quantity:1},{unitPriceCents:33,quantity:2}]) === totalCents([{unitPriceCents:33,quantity:3}]),
    rejects({unitPriceCents:3,quantity:1.5}) && rejects({unitPriceCents:Infinity,quantity:1}),
    totalCents([{unitPriceCents:0,quantity:7}]) === spec.emptyTotal,
    model.includes('Verified-Locked') && spec.scope.includes('ordering')
  ];
}
const perspectives = Object.fromEntries(checked.map((ok,i) => [(phase === 'spec' ? 'P' : 'G') + (i+1),ok ? 'PASS' : 'FAIL']));
console.log(JSON.stringify({role,review_inputs_sha256:process.env.FORGE_REVIEW_INPUTS_SHA256,
  verdict:checked.every(Boolean) ? 'PASS' : 'FAIL', perspectives}));
