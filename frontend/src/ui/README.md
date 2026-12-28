# UI kit

Build Vibing Farmer screens from these parts. Import from `src/ui`, not from the files behind it.

See everything live (sample data, no wallet):

- `/visual/?fixture=kit` shows every part
- `/visual/?fixture=shell&route=home|strategy|crew|history` shows the whole signed-in app
- add `&theme=forest` for dark

The visual direction is in `DESIGN.md` at the repo root. It has not been tested with users.

## Rules

1. **One layer of boxes.** Page, then card. Inside a card use `RowList`, a divider or space. Only controls have a fill.
2. **Four radii.** `--vf-r-panel` 28 (panels, dialogs), `--vf-r-card` 24 (cards), `--vf-r-control` 14 (inputs, option tiles), 999px (buttons, tabs, navigation).
3. **No colored left border.** Say it with a word.
4. **Dialogs are centered and never stacked.** Close the first before opening the next. A long task is a page.
5. **Badges are for exceptions.** `Status` with `ok` or `off` is quiet text. Use `warn` and `danger` only when the person should act.
6. **The whole row is the target.** Give `Row` an `onClick` or `href`, or one `action` button. Never both.
7. **Nothing jumps.** Reserve the space for late values. Show `Unavailable` in place, do not add the row later.
8. **One loading state.** `PageSkeleton`.
9. **Short, plain copy.** Then delete what the page still makes sense without.
10. **One primary button per card.**

## Parts

| Part                       | Use it for                                | Notes                                                                                                           |
| -------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `Page`                     | Title, optional lede, stack of cards      | `meta` sits at the right of the title                                                                           |
| `Card`                     | One subject                               | `aside` holds a status, a count or one action                                                                   |
| `RowList`, `Row`           | Any list                                  | `icon`, `title`, `detail`, `value`, then `onClick`, `href` or `action`                                          |
| `StatGroup`                | Small figures side by side                | A missing `value` reads "Unavailable", never 0                                                                  |
| `MoneyFigure`              | Money                                     | `amount` is `{ units: string, token, decimals }`; `state` is `current`, `stale`, `loading`, `unknown`, `error`… |
| `Meter`                    | Share of a known total                    | `pct` of `null` draws nothing                                                                                   |
| `Status`                   | State of one thing                        | `tone`: `ok`, `off`, `warn`, `danger`                                                                           |
| `StatusNotice`             | A problem that blocks or changes the page | Not for good news                                                                                               |
| `Field`                    | Text input                                | `hint`, `error`, `suffix`; the error replaces the hint                                                          |
| `Segmented`                | Two to four views of the same thing       | The parent owns `value`                                                                                         |
| `Button`                   | Actions                                   | `variant`: `primary`, `secondary`, `danger`                                                                     |
| `Dialog`                   | A short decision                          | Handles focus, Escape, centering and the closing motion                                                         |
| `EmptyState`               | A list with nothing in it                 | Say what will appear, offer one action                                                                          |
| `PageSkeleton`, `Skeleton` | Loading                                   |                                                                                                                 |
| `SolidIcon`                | Icons                                     | Decorative; the button still needs its label                                                                    |
| `useSlidingPill`           | A custom tab bar or nav                   | Pass the container ref, the active key and a selector for the active child                                      |

## A new page

```jsx
import { Button, Card, Page, Row, RowList } from '../ui/index.js'

export function VaultsPage({ vaults, onOpen, onAdd }) {
  return (
    <Page title="Vaults" lede="Where your crew can put money.">
      <Card title="Approved" aside={<Button onClick={onAdd}>Add vault</Button>}>
        <RowList label="Approved vaults">
          {vaults.map((vault) => (
            <Row
              key={vault.id}
              title={vault.name}
              value={vault.apy}
              onClick={() => onOpen(vault)}
            />
          ))}
        </RowList>
      </Card>
    </Page>
  )
}
```

Then add the route in `src/app.jsx`, its label in `routeLabel`, and a sample in `visual/ShellFixture.jsx`.

## Pages that already exist

They take plain data and callbacks. Connect data through the builder; do not reshape it in the component.

| Page             | Component                               | Data comes from                                                                             |
| ---------------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| Overview         | `components/money/MyMoneyRoute.jsx`     | `money/myMoneyModel.js` (`buildMyMoneyModel`), `money/activeGrant.js` (`toActiveGrantView`) |
| Put to work      | `components/strategy/StrategyRoute.jsx` | `onGenerate`, wallet balance, live APR                                                      |
| Crew             | `components/crew/CrewRoute.jsx`         | `crew/buildCrewPersonas.js`                                                                 |
| History          | `screens/HistoryPanel.jsx`              | Reads by `connectedAddress`                                                                 |
| Sidebar balances | `components.jsx` (`Sidebar`)            | `money/shellBalances.js` (`buildShellBalances`)                                             |

`visual/ShellFixture.jsx` has a working example of every prop with sample values.

Never invent an APY, a balance or a status to fill a gap. Pass the unknown state and let the part say so.

## Styles and motion

- `design/vf-soft*.css` holds tokens and the existing pages. `ui/ui.css` styles the kit. `design/vf-motion.css` holds every duration, the curve and the shared transitions, and loads last.
- Use the tokens. A new hex color, radius or duration needs a reason.
- Older class names (`pc-*`, `.btn`, `.card`) still exist. When you touch one of those screens, move it to the kit.
- Motion comes from the [transitions.dev](https://github.com/Jakubantalik/transitions.dev) recipes this app uses. Its license allows shipping them inside a product, not republishing the library, so copy in only what a screen needs.

## Before handing over

```sh
npm test
npm run lint:ci && npm run format:check
npm run foundation:check && npm run brand:check
npm run build
npx playwright test e2e/real-shell.spec.js e2e/pocket-crew.foundation.spec.js
```

Then look at the page in both themes at 390 and 1440 wide, tab through it with the keyboard, and open every dialog.
