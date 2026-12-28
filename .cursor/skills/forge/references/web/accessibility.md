# Accessibility checks for WCAG 2.2

Read on 2026-12-23 from the axe-core 4.14 rule list and W3C pages. Recheck after a new axe-core minor release or six months.

Tools find a part of the problems. The axe-core README claims 57% of issues on average. W3C says that no tool can check everything and that results can be wrong. A clean scan is the start of this list, not the end.

## Automated scan

```js
import AxeBuilder from '@axe-core/playwright';

const results = await new AxeBuilder({ page })
  .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
  .analyze();
expect(results.passes.length).toBeGreaterThan(0);
expect(results.violations).toEqual([]);
for (const item of results.incomplete) console.log(item.id, item.nodes.length);
```

- Put the page in the state first, and wait for it with an assertion. Open the menu, the dialog and the error message. Scan each one.
- `target-size` is the one axe-core rule tagged for WCAG 2.2, and it is off by default. Naming the `wcag22aa` tag turns it on.
- `incomplete` means that axe could not decide, or that a script error stopped the rule. Review each item by hand and record the answer.
- `exclude()` drops the element, everything inside it, and all rules for it. `disableRules()` drops a rule everywhere. Each use needs a reason and an issue link in the code.
- `.options()` replaces earlier `withTags` and `withRules` calls.
- Legacy mode does not scan cross-origin frames.
- `best-practice` rules are useful and are not WCAG failures. Report them separately.

Mutant: remove the label of one input. The scan must report it. If it does not, the scan does not reach that state.

## By hand, for each changed screen

Do these with the keyboard in a real browser, through Playwright or in person. Write one result per line.

| Check | How | Criterion |
|---|---|---|
| Everything works by keyboard | Tab, Shift+Tab, Enter, Space, arrows, Escape. Never use the mouse | 2.1.1 |
| No trap | You can leave every widget. A modal keeps focus and returns it on close | 2.1.2, 2.4.3 |
| Focus is visible | Look at each stop, in light and dark mode | 2.4.7 |
| Focus is not covered | Tab under sticky headers, footers and banners | 2.4.11 |
| Name, role and state | `toHaveAccessibleName`, `toHaveRole`, and an aria snapshot of the changed part | 4.1.2 |
| Status messages | Success, error and loading text appears in a live region that existed before the text | 4.1.3 |
| Error text | Tied to its field, says what to do, not by colour alone | 1.4.1, 3.3.1 |
| Reflow | Width 320 CSS pixels without scrolling in two directions | 1.4.10 |
| Text at 200% | Nothing is cut off or overlaps | 1.4.4 |
| Contrast | Text, icons and focus ring, in each theme and in hover and disabled styles | 1.4.3, 1.4.11 |
| Motion | `reducedMotion: 'reduce'` stops large movement | 2.3.3 (AAA) |

Example for focus return:

```js
const opener = page.getByRole('button', { name: 'Delete' });
await opener.focus();
await page.keyboard.press('Enter');
await expect(page.getByRole('dialog')).toBeVisible();
await page.keyboard.press('Escape');
await expect(page.getByRole('dialog')).toBeHidden();
await expect(opener).toBeFocused();
```

## New in WCAG 2.2

| Criterion | Level | Check |
|---|---|---|
| 2.4.11 Focus Not Obscured (Minimum) | AA | By hand, as above |
| 2.5.7 Dragging Movements | AA | Each drag has a single-pointer alternative, such as move buttons |
| 2.5.8 Target Size (Minimum) | AA | axe `target-size`: 24 by 24 CSS pixels or enough spacing. Exceptions need judgement |
| 3.2.6 Consistent Help | A | Help is in the same relative order on each page that has it |
| 3.3.7 Redundant Entry | A | Data already given in a process is filled in or selectable |
| 3.3.8 Accessible Authentication (Minimum) | AA | Paste and password managers work; no memory or puzzle test without an alternative |

2.4.12, 2.4.13 and 3.3.9 are level AAA. Check them only when the project claims AAA.

## What only a person can settle

Whether alternative text is useful, whether reading order makes sense, whether a screen reader announcement is clear, and whether the task is understandable. Say in the report that these are open. Suggest a check with NVDA on Windows, VoiceOver on macOS and iOS, or TalkBack on Android. Do not simulate the result.

## Sources

- https://github.com/dequelabs/axe-core/blob/develop/doc/rule-descriptions.md and `API.md` beside it
- https://github.com/microsoft/playwright/blob/main/docs/src/accessibility-testing-js.md
- https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/
- https://www.w3.org/WAI/test-evaluate/tools/selecting/
