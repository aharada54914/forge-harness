import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import {
  checkUiProperties, DEFAULT_UI_PROPERTIES, exploreDashboardUi, exploreUiProperties, findBrowserBinary, renderPlaywrightRepro,
  type UiAction, type UiDriver, type UiObservation, type UiProperty,
} from '../../src/packs/ui-pbt.ts';
import { harness, tempRepo } from './fixtures.ts';

const url = 'https://example.test/';
const tab = { kind: 'click', role: 'tab', name: 'Cart', index: 0 } as const;
const buy = { kind: 'click', role: 'button', name: 'Order', index: 0 } as const;

function fixture(defect?: 'exception' | 'overflow' | 'label' | 'price') {
  let cart = false, ordered = false, closed = false;
  let viewport = { width: 1280, height: 800 };
  const actions: UiAction[] = [];
  const observe = async (): Promise<UiObservation> => ({
    url, title: cart ? 'Cart' : 'Home', viewport,
    axNodes: [
      { nodeId: '1', role: 'button', name: 'Help' },
      { nodeId: '2', role: 'tab', name: 'Cart' },
      { nodeId: '3', role: 'button', name: 'Order', disabled: true },
      cart ? { nodeId: '4', role: 'button', name: 'Order' } : { nodeId: '5', role: 'button', name: 'Help' },
      ...(cart ? [{ nodeId: '6', role: 'textbox', name: 'Notes' }] : []),
    ],
    pageErrors: defect === 'exception' && ordered ? ['Order failed'] : [],
    consoleErrors: [], httpErrors: [], brokenImages: 0, bodyTextLength: 25,
    emptyInteractiveLabels: defect === 'label' ? 1 : 0,
    horizontalOverflowPx: defect === 'overflow' && viewport.width < 500 ? 12 : 2,
    custom: { price: defect === 'price' && cart ? -1 : 10 },
  });
  const driver: UiDriver = {
    observe,
    async reset(target) {
      assert.equal(target, url);
      cart = ordered = false;
      viewport = { width: 1280, height: 800 };
      return observe();
    },
    async act(action) {
      actions.push(action);
      if (action.kind === 'resize') viewport = { width: action.width, height: action.height };
      if (action.kind === 'back' || action.kind === 'reload') cart = false;
      if (action.kind === 'fill') assert.ok(cart && action.name === 'Notes');
      if (action.kind === 'click') {
        if (action.name === 'Help') assert.ok(!cart || action.index === 0);
        if (action.role === 'tab') cart = true;
        if (action.name === 'Order') {
          assert.ok(cart);
          assert.equal(action.index, 0);
          ordered = true;
        }
      }
      return observe();
    },
    async close() { closed = true; },
  };
  return { driver, actions, isClosed: () => closed };
}

const price: UiProperty = {
  name: 'nonnegative-price', description: 'Prices cannot be negative',
  check: obs => Number(obs.custom?.price) >= 0 || 'Negative price',
  playwrightAssertion: "expect(Number(await page.getByRole('status').innerText())).toBeGreaterThanOrEqual(0);",
};

test('seeded exploration follows the current enabled AX controls and checks the domain on every render', async () => {
  const a = fixture(), b = fixture();
  let checks = 0;
  const options = { url, seed: 7, extraProperties: [{ ...price, check: (obs: UiObservation, history: readonly UiAction[]) => {
    checks++;
    return price.check(obs, history);
  } }] };
  const result = await exploreUiProperties({ ...options, driver: a.driver });
  assert.equal(result.status, 'PASS');
  assert.equal(result.exitCode, 0);
  assert.equal(result.passedRuns, 10);
  assert.equal(result.totalActionsExecuted, 120);
  assert.equal(result.discoveredControls, 5);
  assert.equal(checks, 130);
  assert.equal(a.isClosed(), false);
  assert.ok(a.actions.some(a => a.kind === 'click' && a.index === 1));
  assert.ok(a.actions.some(a => a.kind === 'fill'));
  assert.deepEqual(await exploreUiProperties({ ...options, driver: b.driver }), result);
  assert.deepEqual(a.actions, b.actions);
});

test('all seven invariants report independently and tolerate small overflow and redirects', async () => {
  const clean = await fixture().driver.reset(url);
  clean.httpErrors.push({ status: 302, url });
  assert.deepEqual(checkUiProperties(clean, []), []);
  const violations = checkUiProperties({ ...clean, pageErrors: ['exception'], consoleErrors: ['error'],
    httpErrors: [...clean.httpErrors, { status: 400, url }], horizontalOverflowPx: 3,
    emptyInteractiveLabels: 1, bodyTextLength: 0, brokenImages: 1 }, []);
  assert.deepEqual(violations.map(v => v.property), ['no-page-errors', 'no-console-errors', 'no-http-errors',
    'no-horizontal-overflow', 'no-broken-images', 'accessible-interactive-names', 'non-empty-render']);
});

test('a missing accessible name fails before the first action', async () => {
  const result = await exploreUiProperties({ url, driver: fixture('label').driver, runs: 1 });
  assert.equal(result.status, 'FAIL');
  assert.equal(result.exitCode, 1);
  assert.equal(result.passedRuns, 0);
  assert.equal(result.totalActionsExecuted, 0);
  assert.equal(result.witness.property, 'accessible-interactive-names');
  assert.deepEqual(result.witness.minimalActions, []);
});

test('a noisy exception trace shrinks to the tab and its action button', async () => {
  const options = { url, seed: 22, runs: 10, maxSteps: 12 };
  const result = await exploreUiProperties({ ...options, driver: fixture('exception').driver });
  assert.equal(result.status, 'FAIL');
  const witness = result.witness;
  assert.equal(witness.property, 'no-page-errors');
  assert.match(witness.reason, /Order failed/);
  assert.ok(witness.originalActions.length > 2);
  assert.deepEqual(witness.minimalActions, [tab, buy]);
  assert.ok(witness.shrinkSteps > 0);
  assert.deepEqual(witness.observation.pageErrors, ['Order failed']);
  assert.match(witness.playwrightCode, /pageerror/);
  assert.equal(witness.playwrightCode.match(/getByRole/g)?.length, 2);
  for (const config of [{ shrink: false }, { maxShrinkAttempts: 0 }]) {
    const full = await exploreUiProperties({ ...options, ...config, driver: fixture('exception').driver });
    assert.deepEqual(full.witness?.minimalActions, witness.originalActions);
    assert.equal(full.witness?.shrinkSteps, 0);
  }
});

test('mobile overflow shrinks to a single resize and custom laws retain their identity', async () => {
  const mobile = await exploreUiProperties({ url, driver: fixture('overflow').driver, seed: 10 });
  assert.equal(mobile.witness?.property, 'no-horizontal-overflow');
  assert.deepEqual(mobile.witness?.minimalActions, [{ kind: 'resize', width: 390, height: 844 }]);
  const domain = await exploreUiProperties({ url, driver: fixture('price').driver, extraProperties: [price], seed: 1 });
  assert.equal(domain.witness?.property, price.name);
  assert.equal(domain.witness.reason, 'Negative price');
  assert.deepEqual(domain.witness.minimalActions, [tab]);
  assert.ok(domain.witness.playwrightCode.includes(price.playwrightAssertion!));
});

test('dashboard authentication is used once across runs and shrinking, with both resources closed', async () => {
  const origin = 'http://127.0.0.1:9876';
  const bootstrapUrl = origin + '/#token=single-use';
  const resets: string[] = [];
  const app = fixture('exception');
  let serverClosed = false;
  const start = async () => ({ url: origin, bootstrapUrl, bootstrapToken: 'single-use', port: 9876,
    close: async () => { serverClosed = true; } });
  const driver: UiDriver = {
    ...app.driver,
    async reset(target) {
      resets.push(target);
      return app.driver.reset(url);
    },
  };
  const clean = fixture();
  const pass = await exploreDashboardUi('.', '.', {
    driver: { ...clean.driver, reset: driver.reset }, runs: 3, maxSteps: 0,
  }, start);
  assert.equal(pass.status, 'PASS');
  assert.deepEqual(resets, [bootstrapUrl, origin + '/', origin + '/']);
  assert.ok(clean.isClosed() && serverClosed);
  resets.length = 0;
  serverClosed = false;
  const failure = await exploreDashboardUi('.', '.', { driver, seed: 22 }, start);
  assert.equal(failure.status, 'FAIL');
  assert.deepEqual(failure.witness.minimalActions, [tab, buy]);
  assert.equal(resets[0], bootstrapUrl);
  assert.ok(resets.length > 1 && resets.slice(1).every(target => target === origin + '/'));
  assert.doesNotMatch(JSON.stringify(failure), /single-use/);
  assert.match(failure.witness.playwrightCode, /FORGE_DASHBOARD_URL/);
  assert.ok(app.isClosed() && serverClosed);

  serverClosed = false;
  const broken = fixture();
  await assert.rejects(exploreDashboardUi('.', '.', { driver: {
    ...broken.driver, async reset() { throw new Error('Navigation failed'); },
  } }, start), /Navigation failed/);
  assert.ok(broken.isClosed() && serverClosed);
});

test('a portable domain check replays its own observation and minimal history', async () => {
  const law: UiProperty = {
    name: 'stay-home', description: 'Stay on the home view',
    check(obs, history) { return history.length === 0 || obs.title === 'Home'; },
  };
  const result = await exploreUiProperties({ url, driver: fixture().driver, properties: [law], seed: 22 });
  assert.equal(result.status, 'FAIL');
  const code = result.witness.playwrightCode;
  assert.ok(code.includes('const history = ' + JSON.stringify([tab])));
  assert.match(code, /obs.title === 'Home'/);
  assert.match(code, /Accessibility.getFullAXTree/);
  assert.deepEqual(ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext } }).diagnostics, []);
});

test('standalone Playwright witnesses use exact role locators, escaped values and property assertions', () => {
  const actions: UiAction[] = [tab, buy, { kind: 'fill', role: 'textbox', name: 'A "quote"', index: 1, value: '\n"\\\ud800' },
    { kind: 'fill', role: 'combobox', name: 'Color', index: 0, value: 'green' },
    { kind: 'resize', width: 390, height: 844 }, { kind: 'key', key: 'Tab' }, { kind: 'reload' }, { kind: 'back' }];
  for (const property of DEFAULT_UI_PROPERTIES) {
    const code = renderPlaywrightRepro(url, actions, property.name);
    assert.ok(code.includes(`await page.goto("${url}")`));
    assert.ok(code.includes('page.getByRole("tab", { name: "Cart", exact: true, disabled: false }).nth(0).click()'));
    assert.ok(code.includes('.nth(1).fill('));
    assert.match(code, /expect\(/);
    const compiled = ts.transpileModule(code, { reportDiagnostics: true, compilerOptions: { target: ts.ScriptTarget.ESNext } });
    assert.deepEqual(compiled.diagnostics, []);
  }
  const dashboard = renderPlaywrightRepro(url + '#token=single-use', [tab], 'no-http-errors', true);
  assert.doesNotMatch(dashboard, /single-use/);
  assert.match(dashboard, /FORGE_DASHBOARD_URL/);
});

test('ui-pbt rejects invalid targets and output paths before requiring a browser', t => {
  const cwd = tempRepo(t);
  const env = { ...process.env, FORGE_CHROME_BIN: join(cwd, 'absent-browser') };
  assert.equal(findBrowserBinary(env), null);
  assert.equal(findBrowserBinary({ FORGE_CHROME_BIN: process.execPath }), process.execPath);
  function cli(...args: string[]) {
    const result = spawnSync(process.execPath, [join(harness, 'bin/forge.mjs'), 'ui-pbt', '--json', ...args],
      { cwd, env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 2, result.stderr + result.stdout);
    return JSON.parse(result.stdout).code;
  }
  for (const args of [[], ['--url', 'file:///etc/hosts'], ['--url', 'javascript:alert(1)'], ['--url', url, '--dashboard'],
    ['--url', url, '--emit-playwright', '../outside.spec.ts'], ['--url', url, '--driver', 'unknown']]) {
    assert.equal(cli(...args), 'INVALID_ARGUMENT');
  }
  assert.equal(cli('--url', url, '--driver', 'cdp'), 'BROWSER_UNAVAILABLE');
});
