import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDashboardSnapshot, escapeJsonForHtml, getCspHeader, renderDashboardHtml, tokensCss } from '../../src/dashboard/render.ts';
import { startDashboardServer } from '../../src/dashboard/server.ts';
import { harness, tempRepo } from './fixtures.ts';

test('DADS error foreground and background have 11.22:1 contrast', () => {
  const luminance = (token: string) => {
    const hex = new RegExp('--dads-' + token + ':(#[0-9a-f]{6})').exec(tokensCss)![1];
    const rgb = [1,3,5].map(i => parseInt(hex.slice(i,i+2),16)/255)
      .map(s => s <= 0.04045 ? s/12.92 : ((s+0.055)/1.055)**2.4);
    return rgb[0]*0.2126 + rgb[1]*0.7152 + rgb[2]*0.0722;
  };
  const contrast = (luminance('error-bg')+0.05)/(luminance('ink-primary')+0.05);
  assert.equal(contrast.toFixed(2),'11.22');
  assert.ok(contrast >= 4.5);
});
test('embedded JSON preserves angle brackets and separators safely across all surfaces', t => {
  const text = '<order>&\u2028\u2029';
  const escaped = escapeJsonForHtml(JSON.stringify(text));
  assert.equal(escaped,'"\\u003corder\\u003e\\u0026\\u2028\\u2029"');
  assert.equal(JSON.parse(escaped),text);
  const snapshot = buildDashboardSnapshot(tempRepo(t),harness);
  assert.ok(snapshot.data, snapshot.error ?? undefined);
  snapshot.data.project = text;
  for (const surface of ['static','loopback','mcp-app'] as const) {
    const html = renderDashboardHtml(snapshot,{surface, nonce:'abc',hostOrigin:'https://host.test'});
    assert.ok(html.includes('\\u003corder\\u003e\\u0026\\u2028\\u2029'));
    assert.ok(!html.includes(text));
    const csp = getCspHeader(surface,'abc','https://host.test');
    assert.match(csp,/default-src 'none'/);
    assert.match(csp,/script-src 'nonce-abc'/);
    assert.doesNotMatch(csp,/unsafe-inline|unsafe-eval/);
    assert.ok(csp.includes(surface === 'loopback' ? "connect-src 'self'" : "connect-src 'none'"));
    if (surface === 'mcp-app') assert.match(csp,/frame-ancestors https:\/\/host\.test;/);
  }
  assert.throws(() => getCspHeader('mcp-app','abc','https://host.test/path'));
});
test('loopback authenticates once and serves exactly four read endpoints', async t => {
  const server = await startDashboardServer(tempRepo(t),harness);
  t.after(server.close);
  const get = (path: string, cookie = '') => fetch(server.url+path,{headers:{cookie}});
  for (const path of ['/','/api/status','/api/events','/assets/tokens.css']) assert.equal((await get(path)).status,401);
  const login = () => fetch(server.url+'/auth',{method:'POST',headers:{origin:server.url,'content-type':'application/json'},
    body:JSON.stringify({token:server.bootstrapToken})});
  const accepted = await login();
  assert.equal(accepted.status,204);
  const cookie = accepted.headers.get('set-cookie')!;
  assert.match(cookie,/HttpOnly; SameSite=Strict/);
  assert.equal((await login()).status,401);
  const session = cookie.split(';')[0];
  assert.match(await (await get('/',session)).text(),/role="tablist"/);
  const status = await (await get('/api/status',session)).json() as ReturnType<typeof buildDashboardSnapshot>;
  assert.equal(status.schema,'forge-dashboard/v1');
  assert.equal(status.error,null);
  assert.equal(await (await get('/assets/tokens.css',session)).text(), tokensCss);
  const stream = await get('/api/events',session);
  assert.match(stream.headers.get('content-type')!,/text\/event-stream/);
  const reader = stream.body!.getReader();
  try {
    const chunk = await reader.read();
    const frame = new TextDecoder().decode(chunk.value);
    const data = JSON.parse(/^event: status\ndata: (.+)$/m.exec(frame)![1]);
    assert.equal(data.revision,status.revision);
  } finally { await reader.cancel(); }
  assert.equal((await get('/missing',session)).status,404);
  assert.equal((await get('/auth',session)).status,405);
});
