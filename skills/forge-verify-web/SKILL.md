---
name: forge-verify-web
description: Choose, order and check the verification of a web UI change with Playwright, covering behaviour, page errors, states, layout, keyboard and WCAG 2.2 accessibility, visual regression, browser races, hostile content and performance, and detect runs that pass without testing anything. Use for any change to components, HTML, CSS, client routing, forms, design tokens or browser test configuration.
license: Apache-2.0
compatibility: The project's own browser test setup; Playwright browsers must already be installed. Reference screenshots belong to one operating system.
metadata:
  pack: forge-core
  version: 6.0.0
---

# forge-verify-web

Prove that a UI change works for a person in a real browser. A green run is a claim, not proof. Read `.agents/skills/forge-gate/SKILL.md` first: it holds the rule that a check must fail before it counts. Run steps 1 to 4 of `.agents/skills/forge-verify-typescript/SKILL.md` before you open a browser.

## Start from the project

1. List the change: `git status --short`, then `git diff --name-only BASE...HEAD`. BASE is the branch the change merges into. Trace each changed component, token or style to the routes that use it. A shared token affects every route.
2. Read `package.json` scripts, `playwright.config.*` (projects, `retries`, `webServer`, snapshot settings) and the CI workflow (which operating system and browsers).
3. Make sure the browser shows this change. `webServer.reuseExistingServer` accepts any server that already answers on the address, including an old build or another checkout. Stop it, or use a free port, then look for one string from your diff in the page.
4. Use the project's scripts. `npx --no-install playwright` never adds the package. Do not install packages or browsers, update screenshots, add retries, exclude elements or loosen a threshold to get a pass. Propose it to the human.

## Name the states first

For each changed screen, list the states that the change can reach: loading, empty, one item, many items, long text, error, offline, disabled, open menu or dialog, signed out. Cover those the diff touches. Most UI defects sit outside the filled-in happy state.

## Checks, cheapest first

Run 1 to 5 for every UI change. Run 6 to 10 only when the risk applies. For a style-only change, row 2 means the existing tests, and rows 6 and 7 are required. If the project has no screenshots, compare pictures from BASE and from the change by eye, and report that as inspection. If it has no axe package, do row 5 and report row 4 as unverified. Stop at the first failure, fix it, and start again from 1.

| # | Risk | Check | Proof |
|---|---|---|---|
| 1 | Broken build | The production build script | Exit 0, and the served page contains the change |
| 2 | Behaviour | One Playwright test per changed state: `npx --no-install playwright test FILE --project=NAME --retries=0` | It failed before the change; it asserts what the user sees |
| 3 | Hidden errors | The page fixture that fails on page errors, console errors and HTTP 4xx and 5xx | A planted `throw` makes it fail |
| 4 | Accessibility rules | axe in every state of the list, with WCAG 2.2 tags | 0 violations, `incomplete` reviewed item by item, `passes` above 0 |
| 5 | Keyboard, focus, zoom | The manual list in `references/accessibility.md` | One recorded result per item |
| 6 | Appearance | Screenshot comparison with committed references | References exist for this platform, and a planted colour change fails |
| 7 | Layout | Widths 320, 768 and 1280, long text, right-to-left if supported | No horizontal overflow; nothing clipped |
| 8 | Races: double submit, late response, navigation during a request | Hold a response with `page.route`, act, release | Fails when the guard is removed |
| 9 | Hostile content in text, links, HTML or URLs | Render it as data and assert that nothing runs | The payload is visible as text |
| 10 | Speed | Lighthouse, several runs, against BASE on the same machine | Median and spread for both; called laboratory data |

Code for 2, 3, 6 and 8 to 10 is in `references/recipes.md`. In a Forge project, `forge ui-pbt --url URL` also explores with random actions; `BROWSER_UNAVAILABLE` is not a pass.

## False passes

| Situation | Why it passes | Detect it |
|---|---|---|
| First screenshot run | A missing reference is written, not compared. By default that run fails, and the next one passes against the unreviewed picture | `--update-snapshots=none`; look at every new picture |
| `-u`, or `--update-snapshots=missing` from 1.64 | The run writes references and passes | Never use it as proof; look for new `.png` files in `git status` |
| Screenshots on another system | File names end in the platform, so a macOS reference does not exist on Linux CI | Create references in the CI image; list the names |
| `--ignore-snapshots`, or a high `threshold` or `maxDiffPixels` | The comparison is off or blind | Plant a small colour change |
| `retries` above 0 | A test that fails and then passes is `flaky`, and the run exits 0 | `--retries=0`, or `--fail-on-flaky-tests` |
| `isVisible()` without `expect` | It returns a value that nobody checks | Use `await expect(locator).toBeVisible()` |
| `toBeHidden()` or a count of 0 | A mistyped locator is always hidden | First assert that the same locator is visible in another state |
| `page.route` with a wrong pattern | The mock is never used and the test still passes | Assert that the handler ran |
| Aria snapshot | It matches in part: missing children are accepted | Use `/children: equal` for the part you changed |
| Page errors | A script can throw while the heading still shows | The fixture in step 3 |
| axe with zero violations | It scanned a loading page or a closed dialog; `incomplete` is not a violation; `exclude` hid the part | Wait for the state; print `passes` and `incomplete` counts |
| axe with the usual tags | `wcag2a` to `wcag21aa` leave out WCAG 2.2, and `target-size` is off by default | Add the `wcag22aa` tag |
| `test.only`, `test.skip`, `--last-failed`, `--only-changed` | Part of the suite never ran | `--forbid-only`; compare the count with `--list` |
| Lighthouse CI | An audit without an assertion is `off`, and `warn` does not fail | Read the assertion list; plant a failing budget |

## Mutants worth planting

- Remove the accessible name of the changed control, or replace the `button` with a clickable `div`. Steps 4 or 5 must fail.
- Remove the `disabled` or in-flight guard of a submit button. Step 8 must fail.

## Stop and report

- Stop when every state on your list has a passing check that killed a mutant, and the full browser suite passes once with `--retries=0` on the final build.
- Never claim "accessible" or "WCAG 2.2 conformant" from a tool. Say which criteria a tool checked, which you checked by hand, and which need a person or assistive technology.
- Never claim that users will see a speed gain from laboratory numbers.
- Stop and ask when a reference picture must change, a new tool or browser is needed, or a check fails on BASE too.
- Report states, commands, projects, counts (passed, flaky, skipped), new pictures, mutants, and every risk you did not verify.

References: `references/tools.md`, `references/recipes.md`, `references/accessibility.md`.
