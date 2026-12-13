import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ForgeError } from '../contracts.ts';
import { startDashboardServer } from '../dashboard/server.ts';
import { fuzzGen } from '../verification/fuzzer.ts';
import { hashSeed, mulberry32, type Rng } from '../verification/pbt-engine.ts';
import { safeEnv } from './support.ts';

export interface AxInteractiveNode {
  nodeId: string;
  role: string;
  name: string;
  disabled?: boolean;
  value?: string;
}

export interface UiObservation {
  url: string;
  title: string;
  axNodes: AxInteractiveNode[];
  consoleErrors: string[];
  pageErrors: string[];
  httpErrors: Array<{ url: string; status: number }>;
  horizontalOverflowPx: number;
  brokenImages: number;
  emptyInteractiveLabels: number;
  bodyTextLength: number;
  viewport: { width: number; height: number };
  custom?: Record<string, unknown>;
}

export type UiAction =
  | { kind: 'click'; role: string; name: string; index: number }
  | { kind: 'fill'; role: string; name: string; index: number; value: string }
  | { kind: 'key'; key: 'Tab' | 'Enter' | 'Escape' | 'ArrowRight' | 'ArrowLeft' }
  | { kind: 'reload' }
  | { kind: 'resize'; width: number; height: number }
  | { kind: 'back' };

export interface UiDriver {
  reset(url: string): Promise<UiObservation>;
  observe(): Promise<UiObservation>;
  act(action: UiAction): Promise<UiObservation>;
  close(): Promise<void>;
}

export interface UiProperty {
  name: string;
  description: string;
  check: (obs: UiObservation, history: readonly UiAction[]) => string | boolean | void;
  /** Playwright assertion source for domain checks that depend on driver-specific data. */
  playwrightAssertion?: string;
}

const clickRoles = ['button', 'tab', 'link', 'checkbox', 'radio', 'switch', 'menuitem'];
const fillRoles = ['textbox', 'searchbox', 'combobox'];
const roles = [...clickRoles, ...fillRoles];
const viewports = [{ width: 1280, height: 800 }, { width: 390, height: 844 }];
const keys = ['Tab', 'Enter', 'Escape', 'ArrowRight', 'ArrowLeft'] as const;
const fuzzText = fuzzGen.adversarialString(128);

export const DEFAULT_UI_PROPERTIES: readonly UiProperty[] = [
  { name: 'no-page-errors', description: 'No uncaught exceptions',
    check: o => o.pageErrors.length ? o.pageErrors.join('\n') : true },
  { name: 'no-console-errors', description: 'No console errors',
    check: o => o.consoleErrors.length ? o.consoleErrors.join('\n') : true },
  { name: 'no-http-errors', description: 'No failed HTTP responses',
    check: o => {
      const failure = o.httpErrors.find(r => r.status >= 400);
      return failure ? `${failure.status} ${failure.url}` : true;
    } },
  { name: 'no-horizontal-overflow', description: 'Content fits the viewport',
    check: o => o.horizontalOverflowPx > 2 ? `Horizontal overflow: ${o.horizontalOverflowPx}px` : true },
  { name: 'no-broken-images', description: 'Images load successfully',
    check: o => o.brokenImages > 0 ? `Broken images: ${o.brokenImages}` : true },
  { name: 'accessible-interactive-names', description: 'Every interactive control has an accessible name',
    check: o => o.emptyInteractiveLabels > 0 ? `Unnamed controls: ${o.emptyInteractiveLabels}` : true },
  { name: 'non-empty-render', description: 'The page renders text', check: o => o.bodyTextLength > 0 },
];

export function checkUiProperties(obs: UiObservation, history: readonly UiAction[], properties = DEFAULT_UI_PROPERTIES) {
  const violations: Array<{ property: string; reason: string }> = [];
  for (const property of properties) {
    try {
      const result = property.check(obs, history);
      if (typeof result === 'string' || result === false) {
        violations.push({ property: property.name, reason: result || property.description });
      }
    } catch (error) {
      violations.push({ property: property.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return violations;
}

export interface UiOptions {
  url: string;
  driver: UiDriver;
  runs?: number;
  maxSteps?: number;
  seed?: number;
  properties?: readonly UiProperty[];
  extraProperties?: readonly UiProperty[];
  fillValues?: readonly string[];
  viewports?: readonly UiObservation['viewport'][];
  shrink?: boolean;
  maxShrinkAttempts?: number;
}

type Target = Pick<AxInteractiveNode, 'role' | 'name'> & { index: number };

function controls(obs: UiObservation): Target[] {
  const counts = new Map<string, number>();
  return obs.axNodes.filter(n => !n.disabled && roles.includes(n.role)).map(({ role, name }) => {
    const key = JSON.stringify([role, name]);
    const index = counts.get(key) ?? 0;
    counts.set(key, index + 1);
    return { role, name, index };
  });
}

function nextAction(rng: Rng, targets: Target[], opts: UiOptions): UiAction {
  const pick = <T>(items: readonly T[]) => items[rng.int(0, items.length - 1)];
  if (targets.length && rng.float() < 0.75) {
    const target = pick(targets);
    if (clickRoles.includes(target.role)) return { kind: 'click', ...target };
    const value = opts.fillValues?.length ? pick(opts.fillValues) :
      rng.float() < 0.5 ? pick(['Forge', 'hello', '42', '検索']) : fuzzText.generate(rng, 32).value;
    return { kind: 'fill', ...target, value };
  }
  const sizes = opts.viewports ?? viewports;
  const choice = rng.int(0, 7);
  if (choice === 0) return { kind: 'back' };
  if (choice === 1) return { kind: 'reload' };
  if (choice < 5 && sizes.length) return { kind: 'resize', ...pick(sizes) };
  return { kind: 'key', key: pick(keys) };
}

interface Failure {
  property: string;
  reason: string;
  observation: UiObservation;
}

function uiProperties(opts: Pick<UiOptions, 'properties' | 'extraProperties'>) {
  return [...(opts.properties ?? DEFAULT_UI_PROPERTIES), ...(opts.extraProperties ?? [])];
}

export async function shrinkUiActions(opts: UiOptions, actions: readonly UiAction[], failure: Failure) {
  let best = [...actions], shrinkSteps = 0, attempts = 0;
  const limit = opts.maxShrinkAttempts ?? 64;
  const properties = uiProperties(opts).filter(p => p.name === failure.property);

  async function replay(candidate: UiAction[]) {
    attempts++;
    let obs = await opts.driver.reset(opts.url);
    const history: UiAction[] = [];
    for (;;) {
      const violation = checkUiProperties(obs, history, properties)[0];
      if (violation) {
        failure = { ...violation, observation: obs };
        best = history;
        shrinkSteps++;
        return true;
      }
      const action = candidate[history.length];
      if (!action) return false;
      // Removing a navigation step may have made a later locator unreachable.
      if ('role' in action && !controls(obs).some(t =>
        t.role === action.role && t.name === action.name && t.index === action.index)) return false;
      obs = await opts.driver.act(action);
      history.push(action);
    }
  }

  // Try the empty trace, then progressively smaller chunks (including suffixes and single actions).
  for (let size = best.length; size > 0 && attempts < limit; size = Math.floor(size / 2)) {
    for (let i = 0; i + size <= best.length && attempts < limit;) {
      if (await replay([...best.slice(0, i), ...best.slice(i + size)])) i = 0;
      else i++;
    }
  }
  return { minimalActions: best, shrinkSteps, ...failure };
}

export type UiResult = {
  url: string;
  seed: number;
  runs: number;
  passedRuns: number;
  totalActionsExecuted: number;
  discoveredControls: number;
} & (
  | { status: 'PASS'; exitCode: 0; witness?: never }
  | { status: 'FAIL'; exitCode: 1; witness: Failure & {
    run: number;
    originalActions: UiAction[];
    minimalActions: UiAction[];
    shrinkSteps: number;
    playwrightCode: string;
  } }
);

export async function exploreUiProperties(opts: UiOptions): Promise<UiResult> {
  const { url, driver, runs = 10, maxSteps = 12, seed = hashSeed(url) } = opts;
  if (!Number.isSafeInteger(runs) || runs < 1 || !Number.isSafeInteger(maxSteps) || maxSteps < 0) {
    throw new RangeError('Expected positive runs and nonnegative maxSteps');
  }
  const rng = mulberry32(seed);
  const properties = uiProperties(opts);
  const discovered = new Set<string>();
  let totalActionsExecuted = 0;
  const stats = () => ({ url, seed, runs, totalActionsExecuted, discoveredControls: discovered.size });
  for (let run = 1; run <= runs; run++) {
    let observation = await driver.reset(url);
    const originalActions: UiAction[] = [];
    for (;;) {
      const targets = controls(observation);
      for (const target of targets) discovered.add(JSON.stringify(target));
      const violation = checkUiProperties(observation, originalActions, properties)[0];
      if (violation) {
        const failure = { ...violation, observation };
        const reduced = opts.shrink !== false && originalActions.length
          ? await shrinkUiActions(opts, originalActions, failure)
          : { ...failure, minimalActions: originalActions, shrinkSteps: 0 };
        const property = properties.find(p => p.name === violation.property)!;
        const playwrightCode = renderPlaywrightRepro(url, reduced.minimalActions, property);
        return { status: 'FAIL', exitCode: 1, ...stats(), passedRuns: run - 1,
          witness: { run, ...reduced, originalActions, playwrightCode } };
      }
      if (originalActions.length >= maxSteps) break;
      const action = nextAction(rng, targets, opts);
      observation = await driver.act(action);
      originalActions.push(action);
      totalActionsExecuted++;
    }
  }
  return { status: 'PASS', exitCode: 0, ...stats(), passedRuns: runs };
}

const overflow = 'Math.max(0, document.documentElement.scrollWidth - window.innerWidth)';
const brokenImages = 'Array.from(document.images).filter(img => img.complete && !img.naturalWidth).length';
const textLength = "(document.body?.innerText ?? '').trim().length";

function playwrightAction(action: UiAction): string {
  switch (action.kind) {
    case 'back': return 'await page.goBack();';
    case 'reload': return 'await page.reload();';
    case 'key': return `await page.keyboard.press(${JSON.stringify(action.key)});`;
    case 'resize': return `await page.setViewportSize({ width: ${action.width}, height: ${action.height} });`;
    case 'click':
    case 'fill': {
      const locator = `page.getByRole(${JSON.stringify(action.role)}, { name: ${JSON.stringify(action.name)}, exact: true, disabled: false }).nth(${action.index})`;
      if (action.kind === 'click') return `await ${locator}.click();`;
      const value = JSON.stringify(action.value);
      if (action.role !== 'combobox') return `await ${locator}.fill(${value}); await ${locator}.dispatchEvent('change');`;
      return `{ const box = ${locator};
    if (await box.evaluate(el => el.tagName === 'SELECT')) {
      await box.evaluate((el, value) => {
        Reflect.set(el, 'value', value);
        for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
      }, ${value});
    } else { await box.fill(${value}); await box.dispatchEvent('change'); }
  }`;
    }
  }
}

// Pure checks travel with the test. Closures and driver-specific observations need a playwrightAssertion.
function domainAssertion(property: UiProperty, actions: readonly UiAction[]) {
  if (property.playwrightAssertion) return property.playwrightAssertion;
  const source = Function.prototype.toString.call(property.check);
  const check = /^\w+\s*\(/.test(source) && !source.startsWith('function') ? 'function ' + source : source;
  return `const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send('Accessibility.getFullAXTree');
  const axNodes = nodes.filter(n => !n.ignored && ${JSON.stringify(roles)}.includes(n.role?.value) &&
    !n.properties?.some(p => p.name === 'disabled' && p.value.value === true))
    .map(n => ({ nodeId: n.nodeId, role: n.role?.value, name: n.name?.value ?? '',
      ...(n.value && { value: String(n.value.value) }) }));
  const observation = { ...await page.evaluate(() => ${observeDocument}), axNodes,
    emptyInteractiveLabels: axNodes.filter(n => !n.name.trim()).length, pageErrors, consoleErrors, httpErrors };
  const history = ${JSON.stringify(actions)};
  const result = (${check})(observation, history);
  expect(result === true || result === undefined, typeof result === 'string' ? result : ${JSON.stringify(property.description)}).toBe(true);`;
}

export function renderPlaywrightRepro(url: string, actions: readonly UiAction[], property: string | UiProperty, dashboard = false) {
  const name = typeof property === 'string' ? property : property.name;
  const lines = [
    "import { test, expect } from '@playwright/test';",
    '',
    `test(${JSON.stringify('UI property: ' + name)}, async ({ page }) => {`,
    '  await page.setViewportSize({ width: 1280, height: 800 });',
  ];
  if (dashboard) {
    lines.push('  const url = process.env.FORGE_DASHBOARD_URL;',
      "  if (!url) throw new Error('Set FORGE_DASHBOARD_URL to a fresh Forge dashboard bootstrap URL');");
  }
  let assertion: string;
  switch (name) {
    case 'no-page-errors':
    case 'no-console-errors':
    case 'no-http-errors':
      lines.push('  const errors = new Array();');
      if (name === 'no-page-errors') lines.push("  page.on('pageerror', e => errors.push(e.message));");
      if (name === 'no-console-errors') lines.push("  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });");
      if (name === 'no-http-errors') {
        if (dashboard) lines.push('  let bootstrap = true;');
        lines.push("  page.on('response', r => {");
        if (dashboard) lines.push("    if (bootstrap && r.status() === 401 && r.url() === new URL(url).origin + '/') { bootstrap = false; return; }",
          "    if (r.status() === 404 && r.request().resourceType() === 'other' && r.url() === new URL(url).origin + '/favicon.ico') return;");
        lines.push("    if (r.status() >= 400) errors.push([r.status(), r.url()]);", '  });');
      }
      assertion = 'expect(errors).toEqual([]);';
      break;
    case 'no-horizontal-overflow': assertion = `expect(await page.evaluate(() => ${overflow})).toBeLessThanOrEqual(2);`; break;
    case 'no-broken-images': assertion = `expect(await page.evaluate(() => ${brokenImages})).toBe(0);`; break;
    case 'non-empty-render': assertion = `expect(await page.evaluate(() => ${textLength})).toBeGreaterThan(0);`; break;
    case 'accessible-interactive-names':
      assertion = roles.map(role =>
        `expect(await page.getByRole('${role}', { name: /^\\s*$/, disabled: false }).count()).toBe(0);`).join('\n  ');
      break;
    default: {
      if (typeof property === 'string') throw new Error('Provide a UiProperty for custom check ' + name);
      if (!property.playwrightAssertion) lines.push(
        '  const pageErrors = new Array(), consoleErrors = new Array(), httpErrors = new Array();',
        "  page.on('pageerror', e => pageErrors.push(e.message));",
        "  page.on('console', m => { if (m.type() === 'error') consoleErrors.push(m.text()); });",
        "  page.on('response', r => { if (r.status() >= 400) httpErrors.push({ url: r.url(), status: r.status() }); });",
      );
      assertion = domainAssertion(property, actions);
    }
  }
  lines.push(`  await page.goto(${dashboard ? 'url' : JSON.stringify(url)});`);
  if (dashboard) lines.push("  await page.locator('#connection').waitFor();");
  lines.push('  await page.waitForTimeout(150);');
  for (const action of actions) lines.push('  ' + playwrightAction(action), '  await page.waitForTimeout(150);');
  lines.push('  ' + (typeof property === 'object' && property.playwrightAssertion || assertion), '});', '');
  return lines.join('\n');
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

export function findBrowserBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.FORGE_CHROME_BIN !== undefined) return executable(env.FORGE_CHROME_BIN) ? env.FORGE_CHROME_BIN : null;
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ];
  if (process.platform === 'win32') {
    for (const dir of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]) {
      if (dir) candidates.push(join(dir, 'Google/Chrome/Application/chrome.exe'), join(dir, 'Microsoft/Edge/Application/msedge.exe'));
    }
  }
  for (const dir of (env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(delimiter).filter(Boolean)) {
    for (const name of ['google-chrome', 'chromium', 'chromium-browser', 'chrome.exe', 'msedge.exe']) candidates.push(join(dir, name));
  }
  return candidates.find(executable) ?? null;
}

interface AxNode {
  nodeId: string;
  backendDOMNodeId?: number;
  ignored: boolean;
  role?: { value: string };
  name?: { value: string };
  value?: { value: unknown };
  properties?: { name: string; value: { value: unknown } }[];
}

interface CdpEvents {
  'Runtime.exceptionThrown': { exceptionDetails: { text: string; exception?: { description?: string } } };
  'Runtime.consoleAPICalled': { type: string; args: { value?: unknown; description?: string }[] };
  'Network.responseReceived': { type: string; response: { status: number; url: string } };
  'Page.loadEventFired': object;
  'Page.frameStoppedLoading': object;
}

type EventMessage = { [K in keyof CdpEvents]: { method: K; params: CdpEvents[K] } }[keyof CdpEvents];
type Reply = { id: number; result: unknown; error?: { message: string } };

async function connectPage(endpoint: string, timeoutMs: number, receive: (event: EventMessage) => void) {
  const socket = new globalThis.WebSocket(endpoint);
  let id = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  function disconnected() {
    for (const entry of pending.values()) entry.reject(new Error('Chrome DevTools disconnected'));
    pending.clear();
  }
  socket.addEventListener('close', disconnected);
  socket.addEventListener('error', disconnected);
  socket.addEventListener('message', event => {
    const msg: EventMessage | Reply = JSON.parse(String(event.data));
    if (!('id' in msg)) return receive(msg);
    const entry = pending.get(msg.id);
    if (msg.error) entry?.reject(new Error(msg.error.message));
    else entry?.resolve(msg.result);
  });
  async function send<T = unknown>(method: string, params: object = {}): Promise<T> {
    const request = ++id;
    const result = Promise.withResolvers<unknown>();
    pending.set(request, result);
    const timer = setTimeout(() => result.reject(new Error('CDP timeout: ' + method)), timeoutMs);
    try {
      socket.send(JSON.stringify({ id: request, method, params }));
      return await result.promise as T;
    } finally {
      clearTimeout(timer);
      pending.delete(request);
    }
  }
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(() => ready.reject(new Error('DevTools connection timeout')), timeoutMs);
  socket.addEventListener('open', () => ready.resolve(), { once: true });
  socket.addEventListener('error', () => ready.reject(new Error('DevTools connection failed')), { once: true });
  try {
    await ready.promise;
    return { send, close: () => socket.close() };
  } catch (error) {
    socket.close();
    throw error;
  } finally { clearTimeout(timer); }
}

interface BrowserOptions {
  binary?: string;
  timeoutMs?: number;
  allowedHttpStatuses?: number[];
  playwrightCli?: boolean;
  dashboard?: boolean;
}

async function pageEndpoint(origin: string, timeoutMs: number) {
  // Chrome can announce the debugger before its first page target has been created.
  const signal = AbortSignal.timeout(timeoutMs);
  while (!signal.aborted) {
    const response = await fetch(origin + '/json/list', { signal, redirect: 'error' });
    const targets = await response.json() as { type: string; webSocketDebuggerUrl: string }[];
    const target = targets.find(t => t.type === 'page');
    if (target) {
      if (!target.webSocketDebuggerUrl.startsWith(origin.replace('http:', 'ws:') + '/devtools/page/')) break;
      return target.webSocketDebuggerUrl;
    }
    await delay(50);
  }
  throw new Error('Chrome did not expose a local page target');
}

async function launchPage(opts: BrowserOptions, timeoutMs: number, receive: (event: EventMessage) => void) {
  const binary = opts.binary ?? findBrowserBinary();
  if (!binary || !executable(binary)) throw new ForgeError('BROWSER_UNAVAILABLE', 2,
    'No headless Chrome/Chromium binary found. Set FORGE_CHROME_BIN or install Chrome/Chromium.');
  const profile = mkdtempSync(join(tmpdir(), 'forge-ui-'));
  const env = safeEnv(profile);
  const child = spawn(binary, ['--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-background-networking',
    '--use-mock-keychain', '--password-store=basic',
    '--user-data-dir=' + profile, 'about:blank'], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const listening = Promise.withResolvers<string>();
  const stopped = Promise.withResolvers<void>();
  const timer = setTimeout(() => listening.reject(new Error('Chrome startup timed out')), timeoutMs);
  child.once('error', error => listening.reject(error));
  child.once('close', () => {
    stopped.resolve();
    listening.reject(new Error('Chrome exited before opening DevTools'));
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-4096);
    const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
    if (match) listening.resolve('http://127.0.0.1:' + match[1]);
  });

  let page: Awaited<ReturnType<typeof connectPage>> | undefined;
  let attached = false;
  async function cli(...args: string[]) {
    const { stdout } = await promisify(execFile)('playwright-cli', ['-s=forge-' + child.pid, ...args],
      { cwd: profile, env, timeout: timeoutMs });
    if (stdout.includes('### Error')) throw new Error('Playwright CLI action failed');
  }
  async function close() {
    try {
      page?.close();
      if (attached) await cli('detach');
    } finally {
      try {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill();
          const force = setTimeout(() => child.kill('SIGKILL'), 1500);
          try { await stopped.promise; } finally { clearTimeout(force); }
        }
      } finally {
        rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
      }
    }
  }
  try {
    const origin = await listening.promise;
    page = await connectPage(await pageEndpoint(origin, timeoutMs), timeoutMs, receive);
    for (const domain of ['Page', 'Runtime', 'Network', 'Accessibility']) await page.send(domain + '.enable');
    if (opts.playwrightCli) {
      await cli('attach', '--cdp=' + origin);
      attached = true;
    }
    return { send: page.send, close, cli };
  } catch (error) {
    await close();
    throw error;
  } finally { clearTimeout(timer); }
}

const observeDocument = `({
  url: location.href, title: document.title, horizontalOverflowPx: ${overflow},
  brokenImages: ${brokenImages}, bodyTextLength: ${textLength},
  viewport: { width: window.innerWidth, height: window.innerHeight }
})`;

// The AX backend node id identifies the DOM element even for computed names and shadow roots.
const interact = `function(kind, value) {
  this.scrollIntoView({ block: 'center', inline: 'center' });
  this.focus();
  if (kind === 'click') { this.click(); return; }
  if (this.isContentEditable) this.textContent = value;
  else {
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(this), 'value')?.set;
    if (setter) setter.call(this, value);
    else this.value = value;
  }
  for (const type of ['input', 'change']) this.dispatchEvent(new Event(type, { bubbles: true, composed: true }));
}`;

export async function createCdpUiDriver(opts: BrowserOptions = {}): Promise<UiDriver> {
  const timeout = opts.timeoutMs ?? 15000;
  const pageErrors: string[] = [], consoleErrors: string[] = [];
  const httpErrors: UiObservation['httpErrors'] = [];
  let loads = 0, bootstrap = false;
  const { send, close, cli } = await launchPage(opts, timeout, event => {
    switch (event.method) {
      case 'Page.loadEventFired':
      case 'Page.frameStoppedLoading': loads++; break;
      case 'Runtime.exceptionThrown': {
        const detail = event.params.exceptionDetails;
        pageErrors.push(detail.exception?.description ?? detail.text);
        break;
      }
      case 'Runtime.consoleAPICalled':
        if (event.params.type === 'error') consoleErrors.push(event.params.args.map(a => a.value ?? a.description).join(' '));
        break;
      case 'Network.responseReceived': {
        const { status, url } = event.params.response;
        if (status < 400 || opts.allowedHttpStatuses?.includes(status)) break;
        if (opts.dashboard && bootstrap && status === 401 && event.params.type === 'Document') {
          bootstrap = false;
          break;
        }
        if (opts.dashboard && status === 404 && event.params.type === 'Other' && url.endsWith('/favicon.ico')) break;
        httpErrors.push({ url, status });
      }
    }
  });

  async function evaluate<T>(expression: string): Promise<T> {
    const reply = await send<{ result: { value: T }; exceptionDetails?: unknown }>('Runtime.evaluate',
      { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) throw new Error('Unable to evaluate UI document');
    return reply.result.value;
  }

  async function tree() {
    const { nodes } = await send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
    return nodes.filter(node => !node.ignored && roles.includes(node.role?.value ?? '') &&
      !node.properties?.some(p => p.name === 'disabled' && p.value.value === true));
  }

  async function observe(): Promise<UiObservation> {
    const axNodes = (await tree()).map(node => ({
      nodeId: node.nodeId, role: node.role!.value, name: node.name?.value ?? '',
      ...(node.value && { value: String(node.value.value) }),
    }));
    const doc = await evaluate<Pick<UiObservation, 'url' | 'title' | 'horizontalOverflowPx' |
      'brokenImages' | 'bodyTextLength' | 'viewport'>>(observeDocument);
    return { ...doc, axNodes, emptyInteractiveLabels: axNodes.filter(n => !n.name.trim()).length,
      pageErrors: [...pageErrors], consoleErrors: [...consoleErrors], httpErrors: [...httpErrors] };
  }

  const resize = (width: number, height: number) => send('Emulation.setDeviceMetricsOverride',
    { width, height, deviceScaleFactor: 1, mobile: false });

  async function navigate(url?: string) {
    const before = loads;
    const result = await send<{ errorText?: string }>(url ? 'Page.navigate' : 'Page.reload', url ? { url } : {});
    if (result.errorText) throw new Error('Navigation failed: ' + result.errorText);
    if (url === 'about:blank') return;
    const deadline = Date.now() + timeout;
    while (loads === before) {
      if (Date.now() >= deadline) throw new Error('Page load timed out');
      await delay(20);
    }
  }

  async function reset(url: string) {
    await navigate('about:blank');
    await resize(1280, 800);
    pageErrors.length = consoleErrors.length = httpErrors.length = 0;
    bootstrap = url.includes('#token=');
    await navigate(url);
    await delay(150);
    if (opts.dashboard || url.includes('#token=')) {
      const deadline = Date.now() + 2000;
      // The bootstrap script clears the hash before POST /auth finishes.
      const ready = opts.dashboard ? "!!document.getElementById('connection')" : "!location.hash.startsWith('#token=')";
      for (;;) {
        try {
          if (await evaluate<boolean>(ready)) break;
        } catch (error) {
          if (Date.now() >= deadline) throw error;
        }
        if (Date.now() >= deadline) throw new Error('UI bootstrap did not complete');
        await delay(50);
      }
    }
    bootstrap = false;
    await send('Page.resetNavigationHistory');
    return observe();
  }

  async function onControl(action: Extract<UiAction, Target>) {
    const node = (await tree()).filter(n => n.role?.value === action.role &&
      (n.name?.value ?? '') === action.name)[action.index];
    if (!node?.backendDOMNodeId) throw new Error('UI control no longer available');
    const { object } = await send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId });
    try {
      const response = await send<{ exceptionDetails?: unknown }>('Runtime.callFunctionOn', {
        objectId: object.objectId, functionDeclaration: interact,
        arguments: [{ value: action.kind }, { value: action.kind === 'fill' ? action.value : '' }],
      });
      if (response.exceptionDetails) throw new Error('UI control action failed');
    } finally {
      await send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => undefined);
    }
  }

  async function act(action: UiAction) {
    switch (action.kind) {
      case 'click':
      case 'fill':
        if (opts.playwrightCli) await cli('run-code', `async page => { ${playwrightAction(action)} }`);
        else await onControl(action);
        break;
      case 'key': {
        const code = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowRight: 39 }[action.key];
        for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent',
          { type, key: action.key, code: action.key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code,
            ...(type === 'keyDown' && action.key === 'Enter' && { text: '\r' }) });
        break;
      }
      case 'resize':
        await resize(action.width, action.height);
        await evaluate('new Promise(resolve => { const t = setTimeout(() => resolve(true), 50); requestAnimationFrame(() => { clearTimeout(t); resolve(true); }); })');
        break;
      case 'reload': await navigate(); break;
      case 'back': await evaluate('history.back()'); break;
    }
    await delay(150);
    return observe();
  }
  return { reset, observe, act, close };
}

export async function exploreDashboardUi(repoRoot: string, harnessRoot: string,
  opts: Omit<UiOptions, 'driver' | 'url'> & { driver?: UiDriver; playwrightCli?: boolean } = {},
  start: typeof startDashboardServer = startDashboardServer): Promise<UiResult> {
  const server = await start(repoRoot, harnessRoot, 0);
  try {
    const driver = opts.driver ?? await createCdpUiDriver({ dashboard: true, playwrightCli: opts.playwrightCli });
    try {
      let first = true;
      const session: UiDriver = {
        reset: async () => {
          const url = first ? server.bootstrapUrl : server.url + '/';
          first = false;
          return driver.reset(url);
        },
        observe: () => driver.observe(), act: a => driver.act(a), close: () => driver.close(),
      };
      const result = await exploreUiProperties({ ...opts, seed: opts.seed ?? hashSeed('forge-dashboard'), driver: session, url: server.url + '/' });
      if (result.status === 'FAIL') {
        const w = result.witness;
        const property = uiProperties(opts).find(p => p.name === w.property)!;
        return { ...result, witness: { ...w, playwrightCode: renderPlaywrightRepro(result.url, w.minimalActions, property, true) } };
      }
      return result;
    } finally { await driver.close(); }
  } finally { await server.close(); }
}
