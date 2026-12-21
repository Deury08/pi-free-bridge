# opencode menu parity with Pi

The owner: "en opencode no veo el menu el cual debe ser igual o muy similar al de pi".
Visibility is fixed (already in the tree); this document covers the remaining half: the
actions.

## Specs

- **S1** Owner's request, verbatim: "en opencode no veo el menu el cual debe ser igual o muy
  similar al de pi".
- **S2** Pi's menu is `MENU_ITEMS` in `index.ts:1187-1195`, 8 entries in 4 sectors
  (`MENU_SECTIONS`): Relay [Instalar / actualizar relay, Estado del relay], WARP [Modo: on / off,
  Instalar/actualizar warp, Reciclar WARP], Red [Protocolo: v1 / v2], Sesión [Modelos, Refrescar
  sesión]. Progressive disclosure (`visibleMenuIndices`) hides rows the machine cannot use.
- **S3** opencode today offers 5 actions from `core/menu.mjs` (`ACTION_IDS`): `status`,
  `recycle-warp`, `set-warp-mode`, `set-warp-exit-mode`, `diagnose`. Missing against Pi:
  protocol v1/v2, refresh session, models, install/update relay, install/update WARP.
- **S4** opencode's menu must be at least as capable as Pi's ("igual o muy similar"):
  the actions missing from S3 are added to the shared action model `core/menu.mjs` and reach the
  opencode TUI through the existing `menuActions()`/`runMenuAction()` path, with the same wording
  discipline (labels in Spanish, refusals keep the relay's own words).
- **S5** Menu visibility: fixed by `mode: "global"` on the keymap layer in
  `packages/opencode/src/tui.js` (opencode 2.5.1 keeps the prompt outside the default "base"
  mode; a layer without an explicit mode registers but slash/palette ignore it). Pinned in
  `packages/opencode/test/opencode-tui.test.mjs`. Do not regress it.
- **S6** Tests: every added action has a test proving it is offered by `menuActions()`, its
  values/choices are right, and `runMenuAction` refuses cleanly when the dependency it needs is
  absent (fails toward silence, never an exception).

## Tasks

- **T1** (S3, S4) add the missing actions to `core/menu.mjs` and wire `runMenuAction`
  (`core/menu.mjs`, `test/core-menu.test.mjs`).
- **T2** (S4, S5) opencode TUI shows and runs them (`packages/opencode/src/tui.js`,
  `packages/opencode/test/opencode-tui.test.mjs`).
- **T3** (S6) suite green measured by the parent: `node --test test/*.test.mjs`,
  `node --test packages/**/*.test.mjs`.

## Log

- **L1** Owner: "en opencode no veo el menu el cual debe ser igual o muy similar al de pi",
  relayed by the OPENCODEMENU agent 2026-12-13.
- **L2** Probes on opencode 2.5.1 (agent 01a298a5): directory discovery
  `<config>/plugins/<name>/tui.js` works; `tui.jsonc` entry did not load; `setup()` never ran
  with id `pi-free-bridge.relay-menu` in `plugins/pi-free-bridge/`, any unique id works; the
  real root cause was the keymap layer's missing global mode. Fixed: `mode: "global"`; verified
  in the real TUI: `/free-bridge` opens "Puente" with 5 actions and runs one.
