---
---

version: alpha
name: Vibing Farmer Obsidian
description: A precise, dark-first control surface for bounded Stellar testnet automation.
colors:
primary: "#0B0D0F"
secondary: "#111417"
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
backgroundColor: "{colors.secondary}"
textColor: "{colors.neutral}"
rounded: "{rounded.md}"
height: 40px
shell-sidebar:
backgroundColor: "{colors.primary}"
textColor: "{colors.neutral}"
width: 216px
shell-surface:
backgroundColor: "{colors.secondary}"
textColor: "{colors.neutral}"
rounded: "{rounded.lg}"

---

## Overview

Vibing Farmer uses an obsidian shell, hairline borders, compact sans typography, and tabular mono numerals. The interface is built around portfolio orientation, bounded execution, and clear recovery actions.

## Colors

The chartreuse accent marks the current action or an active state. It is not a decorative glow. Success, warning, and danger states always include text or an icon alongside color.

## Typography

Geist Variable handles interface copy. JetBrains Mono Variable handles balances, ledgers, addresses, and transaction hashes. Large marketing-style headlines are avoided inside the authenticated app.

## Layout

Desktop uses a 216px sidebar, a 52px header, and a fluid content column. Mobile replaces the sidebar with a four-item bottom navigation and reserves safe-area space below content.

## Shapes

Controls use 8–10px radii. Supporting surfaces use 12px radii. Hairline borders separate groups. No texture, paint splatter, gradient, or ornamental card stack is part of the authenticated shell.

## Components

The primary navigation labels are Overview, Put to work, Crew, and History. Settings and Docs live in the shell footer or mobile More sheet. Onboarding exposes Open VF Wallet and Use faucet before the authenticated overview.

The shell reserves optional contract-backed slots for wallet balance and Max, deposit preview, partial withdrawal presets, principal and realized PnL, and device key storage. Each slot accepts an explicit known or unavailable state. A missing module keeps the slot quiet instead of showing a guessed number.

Put to work can show the available wallet balance, a Max action, and a shortfall path to Open VF Wallet or Use faucet. A deposit review can show Net APY, vault fee, estimated shares, network fee sponsorship, and the external slippage note when those values are supplied by the verified data layer.

Withdraw can expose 25%, 50%, 75%, and Max only when the caller has a verified preset view. Revoked or expired agents are explained as full-exit work. Unknown scope or balance pauses submission and keeps the reason visible.

Overview and History can show principal remaining, realized PnL, and ledger coverage. Partial or unavailable coverage keeps financial values as Unavailable. Settings can expose an opt-in device-storage toggle and a clear-all-keys action with the shared-device and XSS warning.

## Do's and Don'ts

- Use real balances and explicit Unavailable states.
- Keep grant expiry estimated when it comes from a local receipt.
- Show funded-agent recovery through Withdraw before revoke.
- Hold transaction submission when relay sponsorship is unavailable.
- Do not invent APY, TVL, relay quota, radar telemetry, or Base capability.
