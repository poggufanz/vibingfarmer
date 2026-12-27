---
version: alpha
name: Vibing Farmer Obsidian
description: A precise, dark-first control surface for bounded Stellar testnet automation.
colors:
  primary: "#0B0D0F"
  surface: "#111417"
  surface-elevated: "#171B1F"
  tertiary: "#C8F84A"
  neutral: "#F4F7F8"
  muted: "#9BA7B2"
  border: "#2A3036"
  danger: "#FF7C83"
  warning: "#F2C675"
  success: "#75D5A6"
typography:
  page-title:
    fontFamily: Geist Variable
    fontSize: 1.5rem
    fontWeight: 620
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  body:
    fontFamily: Geist Variable
    fontSize: 0.875rem
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: Geist Variable
    fontSize: 0.75rem
    fontWeight: 520
    lineHeight: 1.3
  numeric:
    fontFamily: JetBrains Mono Variable
    fontSize: 2rem
    fontWeight: 500
    lineHeight: 1.1
    fontFeature: "tnum"
rounded:
  sm: 8px
  md: 10px
  lg: 12px
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
components:
  button-primary:
    backgroundColor: "{colors.tertiary}"
    textColor: "{colors.primary}"
    rounded: "{rounded.md}"
    height: 40px
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.neutral}"
    rounded: "{rounded.md}"
    height: 40px
  shell-sidebar:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.neutral}"
    width: 216px
  shell-surface:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.neutral}"
    rounded: "{rounded.lg}"
  panel-elevated:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.neutral}"
    rounded: "{rounded.lg}"
  label-muted:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.muted}"
    rounded: "{rounded.sm}"
  status-danger:
    backgroundColor: "{colors.danger}"
    textColor: "{colors.primary}"
    rounded: "{rounded.sm}"
  status-warning:
    backgroundColor: "{colors.warning}"
    textColor: "{colors.primary}"
    rounded: "{rounded.sm}"
  status-success:
    backgroundColor: "{colors.success}"
    textColor: "{colors.primary}"
    rounded: "{rounded.sm}"
  hairline:
    backgroundColor: "{colors.border}"
    textColor: "{colors.neutral}"
    height: 1px
---

## Overview

Vibing Farmer uses an obsidian shell, hairline borders, compact sans typography, and tabular mono numerals. The authenticated workspace is organized around portfolio orientation, bounded execution, and clear recovery actions. The design is an implementation specification, not a claim that it has been validated by user research.

## Colors

- **Primary (`#0B0D0F`)** provides the quiet workspace background.
- **Surface (`#111417`)** and **surface elevated (`#171B1F`)** create two restrained dark levels.
- **Tertiary (`#C8F84A`)** marks the current action or an active state. It is not a decorative glow.
- **Success, warning, and danger** always include text or an icon alongside color.
- Text and borders are paired with their actual surfaces in CSS. Contrast still needs a browser-level check on every new component.

## Typography

Geist Variable handles interface copy. JetBrains Mono Variable handles balances, ledgers, addresses, and transaction hashes. Page titles stay compact inside the authenticated app. Financial values use tabular numerals so changing values do not shift nearby controls.

## Layout

Desktop uses a 216px sidebar, a 52px header, and a fluid content column. The main navigation is Overview, Put to work, Crew, and History. Mobile replaces the sidebar with a one-row navigation at 390px and keeps content inside the safe-area inset. Settings and Docs stay discoverable in the shell footer or More sheet.

## Elevation & Depth

Depth comes from surface steps and hairline borders. Shadows are reserved for dialogs and command surfaces. The authenticated shell does not use texture, paint splatter, gradients, or ornamental card stacks.

## Shapes

Controls use 8–10px radii. Supporting surfaces use 12px radii. A border separates groups only when it improves scanning or interaction feedback. Pills are reserved for tabs, statuses, and compact filters.

## Components

Onboarding exposes Connect wallet, Open VF Wallet, and Use faucet before the authenticated overview. A disconnected route explains the next task without exposing diagnostics or guessed balances.

Put to work can show the verified wallet balance, a Max action, and a shortfall path to Open VF Wallet or Use faucet. Deposit review accepts Net APY, vault fee, estimated shares, sponsored network fee, and external slippage notes from the data layer. Unknown values stay Unavailable.

Withdraw can expose 25%, 50%, 75%, and Max only when agent scope and balances are verified. Every preset requires confirmation. Revoked or expired agents are explained as full-exit work. Unknown scope, unknown balance, or an unavailable relay pauses submission and keeps the reason visible.

Overview and History can show principal remaining, realized PnL, and ledger coverage. Partial or unavailable coverage keeps financial values as Unavailable. Settings can expose an opt-in device-storage toggle and a clear-all-keys action with the shared-device and XSS warning.

The shell reserves quiet slots for future contract-backed controls. Each slot accepts an explicit known, loading, empty, unavailable, disabled, or error state. A missing module keeps the slot quiet instead of showing a guessed number.

## Do's and Don'ts

- Use real balances and explicit Unavailable states.
- Keep grant expiry estimated when it comes from a local receipt.
- Show funded-agent recovery through Withdraw before revoke.
- Hold transaction submission when relay sponsorship is unavailable.
- Keep Base controls hidden for Stellar-only users unless a capability or historical position is present.
- Do not invent APY, TVL, return, relay quota, radar telemetry, or Base capability.
- Do not use telemetry provenance or protocol diagnostics as primary user copy.
