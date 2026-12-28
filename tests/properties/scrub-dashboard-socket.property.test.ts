// P10 — output hygiene (c1ee933..046c987 support.ts scrubSecrets, dashboard/render.ts, daemon/socket-directory.ts,
// worktree-digest.ts decisions.tsv): secrets never survive scrubbing in any context and scrubbing is idempotent; embedded
// dashboard JSON can never close its <script> element and round-trips exactly; CSP nonces cannot inject; the daemon socket
// directory is accepted only when absolute, canonical, private (0700, ours) and short enough in BYTES for sun_path.
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { privateSocketDirectory, socketDirectory } from '../../src/daemon/socket-directory.ts';
import { buildDashboardSnapshot, escapeJsonForHtml, getCspHeader, renderDashboardHtml } from '../../src/dashboard/render.ts';
import { neutralizeTsvCell } from '../../src/ledger/worktree-digest.ts';
import { scrubSecrets } from '../../src/packs/support.ts';
import { harness, tempRepo } from '../unit/fixtures.ts';
import {
  ALNUM, array, bool, elements, int, json, jsonEqual, oneOf, property, record, stringOf, tuple, unicode, type Arbitrary,
} from './shrinking-pbt.ts';

// ---------------------------------------------------------------------------------------------------
// scrubSecrets
// ---------------------------------------------------------------------------------------------------

const UPPER_DIGIT = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const core = stringOf(ALNUM, { minLength: 14, maxLength: 24 });
interface Secret { text: string; value: string }
const secret: Arbitrary<Secret> = oneOf<Secret>(
  tuple(elements('AKIA', 'ASIA'), stringOf(UPPER_DIGIT, { minLength: 16, maxLength: 16 })).map(([p, v]) => ({ text: p + v, value: p + v })),
  tuple(elements('password', 'PASSWORD', 'passwd', 'pwd', 'secret', 'token', 'apikey', 'api_key', 'AWS_SECRET_ACCESS_KEY'),
    elements('=', ': ', ' = ', ':'), core, stringOf('!#$%^*()-_+.~', { maxLength: 4 }))
    .map(([k, sep, v, tail]) => ({ text: k + sep + v + tail, value: v + tail })),
  tuple(elements('password', 'secret', 'token', 'api-key', 'credential', 'Password'), elements('"', "'"), elements('=', ': ', '":', "':"),
    core, stringOf(' ,;:=!', { maxLength: 4 }))
    .map(([k, q, sep, v, noise]) => ({ text: k + (sep.length > 2 ? sep[0] === q ? sep : q + ':' : sep) + ' ' + q + v + noise + v + q, value: v })),
  core.map(v => ({ text: 'Authorization: Bearer ' + v + '==', value: v })),
  tuple(elements('postgres', 'mysql', 'https', 'redis+tls'), stringOf('abcdefgh', { minLength: 1, maxLength: 6 }), core, stringOf('!$%-_.~:', { maxLength: 3 }))
    .map(([scheme, user, v, tail]) => ({ text: `${scheme}://${user}:${v}${tail}@db.internal:5432/app`, value: v + tail })),
  tuple(elements('ghp_', 'gho_', 'ghu_', 'ghs_', 'ghr_', 'github_pat_'), stringOf(ALNUM + '_', { minLength: 20, maxLength: 40 }))
    .map(([p, v]) => ({ text: p + v, value: v })),
  // Real Slack tokens end in an alphanumeric; a trailing '-' defeats the closing \b (support.ts:192) — see report.
  tuple(elements('xoxb-', 'xoxp-', 'xoxa-', 'xoxr-', 'xoxs-'), stringOf(ALNUM + '-', { minLength: 9, maxLength: 29 }), stringOf(ALNUM, { minLength: 1, maxLength: 1 }))
    .map(([p, v, end]) => ({ text: p + v + end, value: p + v + end })),
  tuple(core, core, core).map(([a, b, c]) => ({ text: `eyJ${a}.eyJ${b}.${c}`, value: c })),
  tuple(elements('RSA ', 'EC ', 'OPENSSH ', ''), stringOf(ALNUM + '+/=\n', { minLength: 20, maxLength: 80 }), core)
    .map(([kind, body, v]) => ({ text: `-----BEGIN ${kind}PRIVATE KEY-----\n${body}${v}\n-----END ${kind}PRIVATE KEY-----`, value: v })),
);
const WORDS = ['deploy', 'ok', 'value', 'count=3', 'user', 'host:443', 'path/to/file', 'a.b', 'x-y', 'note', 'id=7', '(done)', 'é', '日本'];
const context = array(elements(...WORDS), { maxLength: 5 }).map(ws => ws.join(' '));

test('P10: scrubSecrets removes every secret value in any surrounding context and is idempotent', t => {
  property(t, tuple(context, array(secret, { minLength: 1, maxLength: 3 }), context, elements(' ', '\n', '; ', '\t')), ([before, secrets, after, sep]) => {
    const text = [before, ...secrets.map(s => s.text), after].join(sep);
    const once = scrubSecrets(text);
    for (const s of secrets) assert.ok(!once.includes(s.value), `leaked ${JSON.stringify(s.value)} from ${JSON.stringify(s.text)} -> ${JSON.stringify(once)}`);
    assert.ok(once.includes('[REDACTED]'));
    assert.equal(scrubSecrets(once), once, 'idempotent');
  }, { runs: 900 });
});

test('P10: scrubSecrets leaves benign text byte-for-byte unchanged', t => {
  property(t, tuple(context, unicode({ maxLength: 30 }).map(s => s.replace(/[:=@/]/g, ''))), ([words, noise]) => {
    const text = words + ' ' + noise;
    if (/password|passwd|pwd|secret|token|api.?key|credential|bearer|AKIA|ASIA|gh[pousr]_|github_pat_|xox|eyJ|PRIVATE KEY/i.test(text)) return;
    assert.equal(scrubSecrets(text), text);
  }, { runs: 500 });
});

// ---------------------------------------------------------------------------------------------------
// Dashboard escaping
// ---------------------------------------------------------------------------------------------------

const hostile = array(oneOf(
  elements('</script>', '</SCRIPT >', '<script>alert(1)</script>', '<!--', '-->', '<img src=x onerror=alert(1)>', '&amp;', '"', "'",
    '\u2028', '\u2029', '</title>', '<style>', ']]>', '`${x}`', '<\/script', '\\u003c', 'ok'),
  unicode({ maxLength: 8 }),
), { minLength: 1, maxLength: 8 }).map(parts => parts.join(''));

test('P10: escapeJsonForHtml output has no raw <, >, &, U+2028/2029 and parses back to the exact value', t => {
  property(t, json({ maxDepth: 3 }), value => {
    const escaped = escapeJsonForHtml(JSON.stringify(value));
    assert.ok(!/[<>&\u2028\u2029]/.test(escaped));
    assert.ok(jsonEqual(JSON.parse(escaped), value));
  }, { runs: 500 });
});

test('P10: hostile project names and errors never break out of the dashboard markup on any surface', t => {
  const base = buildDashboardSnapshot(tempRepo(t), harness);
  assert.ok(base.data, base.error ?? undefined);
  property(t, record({ project: hostile, error: hostile, surface: elements('static', 'loopback', 'mcp-app') as Arbitrary<'static' | 'loopback' | 'mcp-app'> }), c => {
    const snapshot = structuredClone(base);
    snapshot.data!.project = c.project;
    snapshot.error = c.error;
    const html = renderDashboardHtml(snapshot, { surface: c.surface, nonce: 'n0nce', hostOrigin: 'https://host.test' });
    assert.equal(html.match(/<script/gi)?.length, 2, 'exactly the JSON island and the inline script');
    assert.equal(html.match(/<\/script/gi)?.length, 2);
    assert.ok(!/<img|<!--|<style>(?![^<]*<\/style>)/i.test(html.replace(/<style nonce="n0nce">[\s\S]*?<\/style>/, '')), 'no injected markup');
    const island = /<script type="application\/json" nonce="n0nce" id="snapshot">([\s\S]*?)<\/script>/.exec(html);
    assert.ok(island);
    assert.ok(jsonEqual(JSON.parse(island[1]), JSON.parse(JSON.stringify(snapshot))), 'embedded snapshot round-trips');
  }, { runs: 300 });
});

test('P10: CSP nonces are accepted only from the base64 alphabet, so no nonce can inject a directive', t => {
  property(t, stringOf(ALNUM + "+/_-=' ;\"<>:", { minLength: 1, maxLength: 24 }), nonce => {
    const safe = /^[a-zA-Z0-9+/_-]+=*$/.test(nonce);
    if (safe) assert.match(getCspHeader('static', nonce), new RegExp(`script-src 'nonce-${nonce.replace(/[+/]/g, '\\$&')}';`));
    else assert.throws(() => getCspHeader('static', nonce), /Invalid CSP nonce/);
    if (/['; "<>]/.test(nonce)) assert.equal(safe, false);
  }, { runs: 500 });
});

// ---------------------------------------------------------------------------------------------------
// Daemon socket directory
// ---------------------------------------------------------------------------------------------------

type Kind = 'dir700' | 'dir755' | 'dir711' | 'dir600' | 'file' | 'symlink' | 'missing' | 'trailing-slash' | 'relative' | 'nul' | 'dotdot';
const socketCase = record({
  kind: elements<Kind>('dir700', 'dir700', 'dir700', 'dir755', 'dir711', 'dir600', 'file', 'symlink', 'missing', 'trailing-slash', 'relative', 'nul', 'dotdot'),
  bytes: int(40, 110),
  multibyte: int(0, 12),
  viaEnv: bool(),
});

test('P10: a socket directory is trusted only when absolute, canonical, ours, 0700 and under 84 bytes (not characters)', {skip: process.platform === 'win32'}, t => {
  const base = realpathSync(mkdtempSync(join(process.env.FORGE_SOCKET_DIR ?? (process.platform === 'darwin' ? '/tmp' : tmpdir()), 'fs-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const target = join(base, 'real');
  mkdirSync(target, { mode: 0o700 });
  chmodSync(target, 0o700);
  const previous = process.env.FORGE_SOCKET_DIR;
  t.after(() => { if (previous === undefined) delete process.env.FORGE_SOCKET_DIR; else process.env.FORGE_SOCKET_DIR = previous; });
  let n = 0;
  const seen = new Set<boolean>();
  property(t, socketCase, c => {
    const prefix = base + '/' + (n++).toString(36) + '-';
    const pad = Math.max(1, c.bytes - Buffer.byteLength(prefix));
    const wide = Math.min(c.multibyte, Math.floor(pad / 2));
    const path = prefix + 'é'.repeat(wide) + 'a'.repeat(Math.max(1, pad - 2 * wide));
    try {
      let probe = path;
      switch (c.kind) {
        case 'dir700': case 'dir755': case 'dir711': case 'dir600': case 'trailing-slash': case 'dotdot': {
          mkdirSync(path);
          chmodSync(path, { dir700: 0o700, dir755: 0o755, dir711: 0o711, dir600: 0o600 }[c.kind as 'dir700'] ?? 0o700);
          if (c.kind === 'trailing-slash') probe = path + '/';
          if (c.kind === 'dotdot') probe = path + '/../' + path.slice(base.length + 1);
          break;
        }
        case 'file': writeFileSync(path, ''); chmodSync(path, 0o700); break;
        case 'symlink': symlinkSync(target, path); break;
        case 'relative': probe = path.slice(1); mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); break;
        case 'nul': probe = path + '\0x'; mkdirSync(path, { mode: 0o700 }); chmodSync(path, 0o700); break;
        case 'missing': break;
      }
      const expected = c.kind === 'dir700' && Buffer.byteLength(path) < 84;
      assert.equal(privateSocketDirectory(probe), expected, JSON.stringify({ c, bytes: Buffer.byteLength(probe), chars: probe.length }));
      // Environment values cannot carry NUL (the OS truncates them), so the NUL spelling is only probed directly.
      if (c.viaEnv && c.kind !== 'nul') {
        process.env.FORGE_SOCKET_DIR = probe;
        if (expected) assert.equal(socketDirectory(), probe);
        else assert.throws(() => socketDirectory(), { code: 'DAEMON_SOCKET_UNTRUSTED' });
      }
      seen.add(expected);
    } finally {
      rmSync(path, { recursive: true, force: true });
    }
  }, { runs: 400 });
  assert.equal(seen.size, 2);
});

// ---------------------------------------------------------------------------------------------------
// decisions.tsv cell neutralisation
// ---------------------------------------------------------------------------------------------------

test('P10: neutralized decision cells never contain row/column breaks and never start a spreadsheet formula', t => {
  const cell = oneOf(unicode({ maxLength: 30 }), tuple(elements('=', '+', '-', '@', '"', "'", '\t', '\r', '\n', '\\'), unicode({ maxLength: 20 })).map(([a, b]) => a + b));
  property(t, cell, value => {
    const out = neutralizeTsvCell(value);
    assert.ok(!/[\t\r\n]/.test(out));
    assert.ok(!/^[=+\-@"]/.test(out));
    if (!/^[=+\-@"']/.test(value)) {
      const decoded = out.replace(/\\([\\trn])/g, (_m, ch: string) => ({ '\\': '\\', t: '\t', r: '\r', n: '\n' })[ch]!);
      assert.equal(decoded, value, 'non-formula cells decode exactly');
    }
  }, { runs: 500 });
});
