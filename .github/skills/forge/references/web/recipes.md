# Browser test recipes

Read on 2026-12-23. The fixture, late response, double submit and hostile content recipes ran in Chromium with Playwright 1.58.2, and each failed when its guard was removed. Recheck after a major upgrade or six months.

## Page fixture that fails on hidden errors

```js
import { test as base, expect } from '@playwright/test';

export const test = base.extend({
  page: async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(String(error)));
    page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
    page.on('response', (response) => {
      if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
    });
    await use(page);
    expect(errors, 'browser errors').toEqual([]);
  },
});
export { expect };
```

- A spec that imports `test` from `@playwright/test` bypasses the fixture. Search the changed specs for that import.
- A second page or a popup needs the same listeners.
- When a state expects a 4xx, allow that one URL and status in that test. Do not weaken the fixture.

## Behaviour test

- Find elements by role and accessible name. A test id does not notice a lost name.
- Use assertions that wait: `await expect(locator).toHaveText('Saved')`. Do not use fixed sleeps.
- Assert the result that the user came for: the new row, the stored value after a reload, the focus position. A visible heading proves little.
- Reach each state on purpose. Fulfil the API route with an empty list, one item, 500 items, a 500 response, or a response that you hold.
- Prove that a mock was used. Count calls in the handler and assert the count.
- A mocked API proves the UI against your idea of the API. Keep at least one test against the real server, or a contract check.

## Late response

Hold both requests, answer the newer one, then the older one.

```js
test('an older response does not replace a newer one', async ({ page }) => {
  const held = [];
  await page.route('**/api/search?*', (route) => { held.push(route); });
  await page.goto('/search');
  const box = page.getByRole('searchbox');
  await box.fill('a');
  await expect.poll(() => held.length).toBe(1);
  await box.fill('ab');
  await expect.poll(() => held.length).toBe(2);
  await held[1].fulfill({ json: { hits: ['new'] } });
  await expect(page.getByRole('listitem')).toHaveText(['new']);

  const older = held[0].request();
  if (!older.failure()) {
    const finished = page.waitForEvent('requestfinished', (request) => request === older);
    await held[0].fulfill({ json: { hits: ['old'] } });
    await finished;
    await page.evaluate(() => new Promise((done) => setTimeout(done, 0)));
  }
  await expect(page.getByRole('listitem')).toHaveText(['new']);
});
```

Waiting for the older request to finish is the point. Without it, the last assertion can run before the page handles the response, and passes with the bug present. If the page aborts the older request, `failure()` is set and nothing is left to deliver. A debounced input sends one request; wait past the debounce between the two `fill` calls.

## Double submit

```js
test('two fast clicks send one payment', async ({ page }) => {
  let posts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/pay', async (route) => {
    posts += 1;
    await gate;
    await route.fulfill({ json: {} });
  });
  await page.goto('/pay');
  await page.getByRole('button', { name: 'Pay' }).dblclick();
  await expect.poll(() => posts).toBeGreaterThan(0);
  release();
  await expect(page.getByRole('status')).toHaveText('Paid');
  expect(posts).toBe(1);
});
```

A UI guard is a convenience. The server still needs an idempotency check, and that needs its own test.

## Hostile content

```js
const payload = '<img src=x onerror="window.__ran=true">';
// Store or mock `payload` as the user-controlled value, then open the page.
await expect(page.getByText(payload)).toBeVisible();
expect(await page.evaluate(() => window.__ran)).toBeUndefined();
```

- Both assertions are needed. The second alone passes when the value was never rendered.
- Repeat for each sink that the diff touches: text, attribute, `href` with `javascript:`, HTML from a sanitizer, and values in a URL.
- A framework that escapes text does not protect `dangerouslySetInnerHTML`, `v-html`, `{@html}` or a direct `innerHTML`. Search the diff for them.

## Screenshots

1. Create references only on the system that compares them. For Linux CI, use the Playwright container image with the same version as the project's package. It needs Docker, which is a proposal if the project has none.
2. Run with `--update-snapshots=none`. A missing reference then fails.
3. Look at each new or changed picture yourself, and show it to the human. An approved wrong picture protects the defect.
4. Prefer one component over a full page. Mask or freeze times, avatars, random data and web fonts.
5. Set one viewport, locale, time zone and colour scheme in the configuration. Test dark mode as its own project.
6. Record any `threshold`, `maxDiffPixels` or `mask`. The default `threshold` of 0.2 can miss a subtle colour change, so check contrast separately.

Playwright names a file `NAME-PROJECT-PLATFORM.png`, for example `home-1-chromium-darwin.png`. Vitest browser mode has its own comparison, with browser and platform in the name.

## Flakiness

- `--repeat-each 20 --retries=0` on the changed spec, once. Any failure is a finding, not noise.
- `--shuffle` exists in recent releases. Check `npx --no-install playwright test --help`.
- `--trace on` on the failing test records what happened. Read the trace before you add a wait.
- `--last-failed` and `--only-changed` are for speed while you work. The final run uses neither.

## Performance

1. Build BASE and the change for production. Serve both the same way on the same machine.
2. Run Lighthouse at least 5 times for each, one after the other and never in parallel. Compare medians and the spread.
3. Treat a difference inside the spread as no difference.
4. Use budgets for stable facts, such as script bytes and request count. Use timings as a hint.
5. For Lighthouse CI, set `level` to `error` for each audit that must fail the run. Do not use `temporary-public-storage`: it publishes the report to a public address. `lhci autorun` only warns when an upload fails.

Good field values are LCP of 2.5 s or less, INP of 200 ms or less and CLS of 0.1 or less, each at the 75th percentile, with mobile and desktop separate. A lab run has no real users, so it cannot measure these percentiles. INP needs real interaction. Ask for field data when the claim is about users.
