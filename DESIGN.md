---
version: alpha
name: Vibing Farmer Soft Shell
description: Two soft panels, one wallet, and a crew whose limits are always in view.
colors:
  primary: "#1C211D"
  shell: "#F4F5F1"
  surface: "#FFFFFF"
  well: "#ECEEE7"
  field: "#DFE7D4"
  tertiary: "#C8F84A"
  on-tertiary: "#1B2410"
  tertiary-soft: "#E9F6C6"
  tertiary-text: "#3D6410"
  forest: "#22352A"
  muted: "#5C655D"
  border: "#E4E7DE"
  danger: "#B23631"
  danger-soft: "#FBEAE8"
  dark-shell: "#151816"
  dark-surface: "#1E2320"
  dark-text: "#EFF2ED"
typography:
  page-title:
    fontFamily: Hanken Grotesk Variable
    fontSize: 2rem
    fontWeight: 600
    lineHeight: 1.15
    letterSpacing: "-0.03em"
  money:
    fontFamily: Hanken Grotesk Variable
    fontSize: 3.75rem
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.045em"
    fontFeature: "tnum"
  body:
    fontFamily: Hanken Grotesk Variable
    fontSize: 0.9375rem
    fontWeight: 400
    lineHeight: 1.5
  label:
    fontFamily: Hanken Grotesk Variable
    fontSize: 0.84rem
    fontWeight: 500
    lineHeight: 1.4
rounded:
  control: 14px
  card: 24px
  panel: 28px
  full: 999px
spacing:
  xs: 4px
  sm: 8px
  gap: 14px
  md: 16px
  lg: 24px
components:
  button-primary:
    backgroundColor: "{colors.tertiary}"
    textColor: "{colors.on-tertiary}"
    rounded: "{rounded.full}"
    height: 44px
  button-secondary:
    backgroundColor: "{colors.well}"
    textColor: "{colors.primary}"
    rounded: "{rounded.full}"
    height: 44px
  button-danger:
    backgroundColor: "{colors.danger-soft}"
    textColor: "{colors.danger}"
    rounded: "{rounded.full}"
    height: 44px
  shell-sidebar:
    backgroundColor: "{colors.shell}"
    textColor: "{colors.primary}"
    rounded: "{rounded.panel}"
    width: 292px
  card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.card}"
  input:
    backgroundColor: "{colors.well}"
    textColor: "{colors.primary}"
    rounded: "{rounded.control}"
    height: 48px
  dialog:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.primary}"
    rounded: "{rounded.panel}"
    width: 480px
  status-problem:
    backgroundColor: "{colors.danger-soft}"
    textColor: "{colors.danger}"
    rounded: "{rounded.full}"
---

## Overview

The signed-in workspace is two rounded panels floating on a sage field: navigation on the left, one page on the right. At the foot of the navigation sits a wallet with one card per crew member tucked inside it. That stack is the product in one picture: one wallet, one signature, several agents. This is an implementation specification. It has not been validated with users.

Building a screen? Start from the kit in `frontend/src/ui` (its README has the rules and the parts list).

## Colors

- **Lime (`#C8F84A`)** marks the next action, the current step, or something that is on. One lime button per card.
- **Lime text (`#3D6410`)** is the readable version of lime on light surfaces. Lime itself is never used for text there.
- **Sage field** appears only behind the two panels. Cards stay white in light and `#1E2320` in dark.
- Each crew member keeps one color everywhere: Sprout pale lime or mid green, Clover lime, Mochi forest.
- Danger always comes with a word. Status never relies on color alone.
- The app opens dark. The choice is saved on the device. Landing, Explorer, Ecosystem and Replay stay dark.

## Typography

Hanken Grotesk Variable for everything, including money, with tabular numerals. JetBrains Mono Variable is only for addresses and hashes.

## Layout

Desktop: 292px navigation, 14px gaps, 68px header, content up to 1160px. The main navigation is Overview, Put to work, Crew and History. Risks, Settings and Docs are rows above the wallet. Every sidebar row is 40px high with a 4px gap, spans the full width, and keeps 8px between icon and label; groups are 24px apart. Collapsed, the rail shows centered icons with a tooltip on the right. Between 768 and 1023px the navigation becomes an icon rail. Below 768px it becomes a floating bottom bar with five items, and Settings, Docs and Risks move into More.

## Elevation & Depth

The two panels carry the only large shadow. Selected pills and the account button carry a small lift. Cards have a hairline and no shadow. Nothing is recessed or bevelled.

One layer of boxes: a card sits on the page, and nothing inside a card draws its own box. Rows are separated by a line, groups by space. Only things you can press or type in have a fill.

## Shapes

Four radii: panels and dialogs 28px, cards 24px, inputs and option tiles 14px, buttons, tabs and navigation fully round. No other value.

## Motion

Tokens live in `frontend/src/design/vf-motion.css` and follow the transitions.dev recipes: one curve, 250ms in, 150ms out. A dialog scales from 96%. The selected pill slides between tabs, steps and navigation rows. Buttons press to 97%; wide rows darken instead. Focus rings never animate, nothing moves its neighbours, and reduced motion turns all of it off.

## Components

Dialogs are always centered, on a phone too, and one never opens on top of another. Settings is a page, not a dialog.

A normal state is a dot and a word. A filled badge means something needs attention.

When a row or a card header opens something, the whole row is the target.

Every page loads with the same outline (`PageSkeleton`).

Crew access on Overview shows what is left of the signed budget and how long access lasts, each with a meter. A meter appears only when the original total was recorded on this device. Ledger counts stay out of this card.

Each agent's spending limit, end date, Withdraw and Stop access live in that agent's own card on Crew. The separate list is only for agents outside the crew lanes or in need of recovery.

Quick actions opens with Ctrl K or Command K and reaches every page plus the theme switch.

Onboarding exposes Connect wallet, Open VF Wallet, and Use faucet before the authenticated overview. A disconnected route explains the next task without exposing diagnostics or guessed balances.

Put to work can show the verified wallet balance, a Max action, and a shortfall path to Open VF Wallet or Use faucet. Deposit review accepts Net APY, vault fee, estimated shares, sponsored network fee, and external slippage notes from the data layer. Unknown values stay Unavailable.

Withdraw can expose 25%, 50%, 75%, and Max only when agent scope and balances are verified. Every preset requires confirmation. Revoked or expired agents are explained as full-exit work. Unknown scope, unknown balance, or an unavailable relay pauses submission and keeps the reason visible.

Overview and History can show principal remaining, realized PnL, and ledger coverage. Partial or unavailable coverage keeps financial values as Unavailable. Settings can expose an opt-in device-storage toggle and a clear-all-keys action with the shared-device and XSS warning.

The shell reserves quiet slots for future contract-backed controls. Each slot accepts an explicit known, loading, empty, unavailable, disabled, or error state. A missing module keeps the slot quiet instead of showing a guessed number.

## Do's and Don'ts

- No colored left borders, no box inside a box, no badge for a normal state.
- Write the shortest plain sentence, then try deleting it.
- Use real balances and explicit Unavailable states.
- Keep grant expiry estimated when it comes from a local receipt.
- Show funded-agent recovery through Withdraw before revoke.
- Hold transaction submission when relay sponsorship is unavailable.
- Keep Base controls hidden for Stellar-only users unless a capability or historical position is present.
- Do not invent APY, TVL, return, relay quota, radar telemetry, or Base capability.
- Do not use telemetry provenance or protocol diagnostics as primary user copy.
