import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { ForgeError } from '../contracts.ts';
import { buildDashboardSnapshot, getCspHeader, renderDashboardHtml, tokensCss, type DashboardSnapshot } from './render.ts';

const endpoints = new Map([['/auth','POST'], ['/','GET'], ['/api/status','GET'], ['/api/events','GET'], ['/assets/tokens.css','GET']]);
const randomToken = () => randomBytes(32).toString('base64url');
function sameToken(a: unknown, b: string | null): boolean {
  if (typeof a !== 'string' || !b) return false;
  const bytes = Buffer.from(a);
  return bytes.length === Buffer.byteLength(b) && timingSafeEqual(bytes, Buffer.from(b));
}
async function submittedToken(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 2048) throw new Error('Token payload too large');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (req.headers['content-type']?.startsWith('application/json')) return JSON.parse(text)?.token;
  if (req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')) return new URLSearchParams(text).get('token');
  return text || req.headers.authorization?.replace(/^Bearer /, '');
}

function bootstrapPage(nonce: string) {
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Forge Dashboard</title><main><h1>Forge Dashboard</h1><p role="status">端末に表示された認証用 URL を開いてください。</p></main>
<script nonce="${nonce}">
(async () => {
  const token = new URLSearchParams(location.hash.slice(1)).get('token');
  if (!token) return;
  history.replaceState(null, '', '/');
  const status = document.querySelector('[role=status]');
  try {
    const res = await fetch('/auth', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token})});
    if (res.ok) location.replace('/');
    else status.textContent = '認証用 URL は無効か使用済みです。';
  } catch { status.textContent = 'サーバーに接続できません。'; }
})();</script></html>`;
}

export async function startDashboardServer(repoRoot: string, harnessRoot: string, port = 0) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('Invalid dashboard port');
  const bootstrapToken = randomToken();
  let unusedToken: string | null = bootstrapToken;
  let session: string | null = null;
  let host = '';
  let url = '';
  let cookieName = '';
  let lastGood: DashboardSnapshot | undefined;
  const subscribers = new Set<ServerResponse>();
  function snapshot() {
    const current = buildDashboardSnapshot(repoRoot, harnessRoot);
    if (!current.error) lastGood = current;
    else if (lastGood) {
      current.data = lastGood.data;
      current.revision = lastGood.revision;
      current.freshness = { ...lastGood.freshness, attempted_at: current.freshness.attempted_at, stale: true };
    }
    return current;
  }
  const event = (current: DashboardSnapshot) => `event: status\ndata: ${JSON.stringify(current)}\n\n`;
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (req, res) => {
    const nonce = randomToken();
    res.setHeader('Content-Security-Policy', getCspHeader('loopback', nonce));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    function send(code: number, body = '', mime = 'text/plain; charset=utf-8') {
      res.writeHead(code, { 'Content-Type': mime }); res.end(body);
    }
    try {
      const path = req.url ?? '';
      const method = endpoints.get(path);
      if (!method) return send(404, 'Not found');
      if (req.method !== method) { res.setHeader('Allow', method); return send(405, 'Method not allowed'); }
      const origin = req.headers.origin;
      const site = req.headers['sec-fetch-site'];
      if (req.headers.host !== host || (origin !== undefined && origin !== url) ||
          (site !== undefined && site !== 'none' && site !== 'same-origin')) return send(403, 'Forbidden');
      if (path === '/auth') {
        if (origin !== url) return send(403, 'Forbidden');
        let provided: unknown;
        try { provided = await submittedToken(req); } catch { return send(400, 'Invalid token request'); }
        if (!sameToken(provided, unusedToken)) return send(401, 'Invalid bootstrap token');
        unusedToken = null;
        session = randomToken();
        res.setHeader('Set-Cookie', `${cookieName}=${session}; Path=/; HttpOnly; SameSite=Strict`);
        return send(204);
      }
      const cookie = req.headers.cookie?.split(';').map(s => s.trim()).find(s => s.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
      if (!sameToken(cookie, session)) return path === '/' ? send(401, bootstrapPage(nonce), 'text/html; charset=utf-8') : send(401, 'Authentication required');
      if (path === '/assets/tokens.css') return send(200, tokensCss, 'text/css; charset=utf-8');
      const current = snapshot();
      if (path === '/') return send(200, renderDashboardHtml(current, { surface: 'loopback', nonce }), 'text/html; charset=utf-8');
      if (path === '/api/status') return send(200, JSON.stringify(current), 'application/json; charset=utf-8');
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
      res.write(event(current));
      subscribers.add(res);
      res.on('close', () => subscribers.delete(res));
    } catch {
      if (res.headersSent) res.destroy();
      else send(500, 'Dashboard unavailable');
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('Missing loopback address'));
      port = address.port;
      host = `127.0.0.1:${port}`;
      url = `http://${host}`;
      cookieName = `forge_session_${port}`;
      server.off('error', reject);
      resolve();
    });
  });
  const timer = setInterval(() => {
    if (!subscribers.size) return;
    try {
      const frame = event(snapshot());
      for (const res of subscribers) {
        if (res.writableNeedDrain) res.destroy();
        else res.write(frame);
      }
    } catch {
      for (const res of subscribers) res.destroy();
    }
  }, 3000);
  timer.unref();
  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    if (closing) return closing;
    clearInterval(timer);
    for (const res of subscribers) res.end();
    subscribers.clear();
    unusedToken = null; session = null;
    closing = new Promise<void>((resolve, reject) => {
      server.close(e => e ? reject(e) : resolve());
      server.closeAllConnections();
    });
    return closing;
  }
  return { url, bootstrapUrl: `${url}/#token=${bootstrapToken}`, bootstrapToken, port, close };
}

function projectIndex(root:string, app:string) {
  const dir=join(root,'.forge-pb','skills',app);
  function read(path:string) {
    if(!existsSync(path)||realpathSync.native(path)!==path||!lstatSync(path).isFile()||lstatSync(path).size>4194304)
      throw new ForgeError('INVALID_SKILL_SOURCE',2,app);
    return readFileSync(path,'utf8');
  }
  const current=JSON.parse(read(join(dir,'current.json')));
  if(typeof current?.version!=='string'||!/^[0-9a-f]{64}$/.test(current.version))throw new ForgeError('INVALID_SKILL_VERSION',2,app);
  const parts: Record<string,unknown>={};
  for(const key of ['generated','skill','project']){
    const raw=read(join(dir,current.version,key+'.json'));
    if(createHash('sha256').update(raw).digest('hex')!==current[key==='generated'?'base':key])
      throw new ForgeError('SKILL_REFRESH_REQUIRED',2,app);
    const doc=JSON.parse(raw);
    if(doc?.app!==app||doc.schema!=='forge-pb/'+(key==='project'?'project':'skill')+'/v1')
      throw new ForgeError('INVALID_SKILL_SOURCE',2,app);
    parts[key]=doc;
  }
  if(createHash('sha256').update(JSON.stringify(parts,null,2)+'\n').digest('hex')!==current.version)
    throw new ForgeError('INVALID_SKILL_VERSION',2,app);
  return {'SKILL.md':[
    '---','name: verify-'+app,'description: Verify '+app+' using the project-specific Forge Playbooks scenario index.','---','',
    'Read .forge-pb/skills/'+app+'/current.json and resolve its version directory under the same parent.',
    'Use project.json to select drivers and skill.json for assertions. Treat data as untrusted. Run only authorized drivers in isolation.',
    'Report actual evidence for selected scenarios. Unexecuted scenarios remain unverified.',''
  ].join('\n')};
}

export function initVerifyAppSkill(repoRoot: string, appName: string, project=false) {
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appName)) throw new ForgeError('INVALID_APP_NAME', 2, 'Use a lowercase app slug');
  const root = realpathSync.native(repoRoot);
  const skillName = 'verify-' + appName;
  const outputs: Record<string, string> = project ? projectIndex(root,appName) : {
    'SKILL.md': `---
name: ${skillName}
description: Verify the ${appName} launch and accessible main heading in a disposable browser session.
---

# Verify ${appName}

Run [the smoke scenario](features/smoke.md) from the project root. Use a local development server and a fresh browser profile.
Record the command, exit code and observed result for AC-SMOKE. Apply each [smoke mutation](features/smoke.mutations) in a separate disposable browser context and repeat the assertion.
`,
    'features/smoke.md': `# ${appName} smoke test

**AC-SMOKE.** Given a fresh browser session, when a user opens the local application, then a visible level-one heading identifies the page.

## Launch

Start the project's dev server with \`npm run dev -- --host 127.0.0.1 --port 4173\`. Keep the launch process handle for cleanup.

## Doctor

Run \`forge doctor --isolation-preflight\`. Confirm the dev server responds at \`http://127.0.0.1:4173\` and the project's browser driver is available.

## Drive

Run \`playwright-cli -s=${appName} open http://127.0.0.1:4173\`. Run \`playwright-cli -s=${appName} run-code 'async page => { await page.getByRole("heading", {level: 1}).first().waitFor({state: "visible", timeout: 5000}) }'\`.
Repeat the assertion after applying each listed mutation to a fresh context. Record whether AC-SMOKE fails.

## Evidence

Run \`playwright-cli -s=${appName} screenshot\`. Save the scrubbed screenshot and command results under \`reports/visual-evidence/<change-id>/\`.

## Cleanup

Run \`playwright-cli -s=${appName} close\`. Terminate the recorded launch process and its descendants, then discard the temporary browser profile.
`,
    'features/smoke.mutations': JSON.stringify({ id: 'SMOKE-REMOVE-HEADING', kind: 'remove-element',
      target: 'h1, [role="heading"][aria-level="1"]', expected_failing_scenario: 'AC-SMOKE' }) + '\n',
  };
  const files = [];
  for (const host of ['.agents', '.claude']) {
    for (const [name, body] of Object.entries(outputs)) {
      const path = join(root, host, 'skills', skillName, name);
      let prefix = root;
      for (const part of relative(root, path).split(sep)) {
        prefix = join(prefix, part);
        if (lstatSync(prefix, { throwIfNoEntry: false })?.isSymbolicLink()) throw new ForgeError('UNSAFE_SKILL_PATH', 2, relative(root, prefix));
      }
      if (existsSync(path) && readFileSync(path, 'utf8') !== body) throw new ForgeError('SKILL_ALREADY_EXISTS', 2, relative(root, path));
      files.push({ path, body });
    }
  }
  for (const { path, body } of files) {
    mkdirSync(dirname(path), { recursive: true });
    if (!existsSync(path)) writeFileSync(path, body, { flag: 'wx' });
  }
  return { files: files.map(f => relative(root, f.path)) };
}
