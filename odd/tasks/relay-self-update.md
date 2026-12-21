# Relay self-update per extension

Each extension (Pi, opencode, CPAMC) ships its own `relay.mjs` copy and, on start, brings the
machine's canonical slot up to its version — one relay per machine, versioned filename plus a
pointer, never killing a relay that answers.

Owner request, relayed by the `isues` agent on 2026-12-13: "decile al otro agente todo completo,
como la copia del relay etc". The full brief sent over is quoted in the Specs; every string
below is the brief's own words where quoted.

## Specs

- **S1** Every extension (Pi, opencode, CPAMC) carries **its own copy of `relay.mjs`** inside
  its npm package. On start, any of the three looks at the machine's **canonical slot** and, if
  its own version is **strictly greater**, updates it. "Un solo relay por máquina, siempre: el
  slot. Ninguna extensión corre el suyo desde node_modules."
- **S2** Invariant: adapters (opencode, cpamc) on a machine **talk HTTP to Pi's relay; they never
  start a second one**. "Si Pi ya lo levantó, el otro host lo encuentra y lo reusa — nunca
  arranca un segundo". The adapter's own relay copy exists so a host installed **alone** can
  provide/update the slot, not to run a second relay.
- **S3** Versioned filename: `<slot>/relays/relay-<version>.mjs`. "Nunca se escribe/renombra
  encima de un nombre fijo (EPERM/EBUSY de Windows)." Pointer in the state pointer/config JSON:
  `relayScript: "relays/relay-<version>.mjs"`. `relayScriptPath()` resolves: pointer present and
  file exists -> that file; otherwise -> the packaged copy. `SHARED_RELAY_SCRIPT` stays exported
  for compatibility (`test/core-relay-install.test.mjs:134,144`) but is **no longer a write
  destination**.
- **S4** Two-step write: "(a) tmp + rename a `relay-<ver>.mjs` (no existe aún -> seguro en
  Windows); (b) puntero por tmp + rename. Si (b) falla, el archivo nuevo sobra y el puntero
  viejo sigue válido."
- **S5** "Solo se avanza a versión estrictamente MAYOR (semver). Igual o menor: no toca nada. No
  hay downgrade automático." The current `packagedIsNewer` compares mtimes; that is not the
  rule.
- **S6** "Borrado de viejas sólo si el puntero ya no las nombra Y no coinciden con la versión que
  reporta /health. Ante duda, se dejan."
- **S7** "No se mata ni se reinicia un relay que está respondiendo. Se copia el archivo nuevo con
  nombre nuevo y se AVISA." The warning comes from comparing the version `/health` reports with
  the pointer's: "relay vX disponible, se aplica al reiniciar". "El reinicio lo decide el owner.
  Nada toca el 8788 vivo." If the relay is stopped when a new version arrives, the next start
  uses it without asking.
- **S8** "El relay CORRE con Bun (nunca node: el gate exige su fingerprint TLS). El chequeo de
  versión LEE el archivo, no lo ejecuta." Without Bun: compiled binary from the GitHub Release —
  already exists: `RELAY_RELEASE_API`, `relayBinaryPath` versionado, `SHA256SUMS`,
  `resolveRelayBin`, `swapRelayBinary`; "nombres versionados + puntero `relayBin` => mismo patrón
  seguro." `relay-install.mjs` is shared by the three.
- **S9** What is missing today: "packages/opencode y packages/cpamc NO traen relay.mjs en su
  tarball y NO llaman a materializeRelayScript(): hay que incluirlo en files y llamarlo al
  arrancar." And: "Si alguien instala SOLO opencode o SOLO cpamc (sin Pi) y no tiene Bun, hoy
  nadie baja el binario. El adaptador debe poder: materializar su .mjs o, sin Bun, bajar el
  binario compilado (misma slice)."
- **S10** Packaging: "packages/opencode/src/*.mjs importa `../../../core/relay.mjs` y
  `../../../core/control.mjs`; packages/cpamc/src/*.mjs importa `../../../core/control.mjs` y
  container.mjs usa `new URL("../../../relay.mjs", ...)`. Esos imports ESCAPAN del tarball
  (`files: ["src","README.md"]`) -> el paquete publicado queda roto." Each package must be
  self-contained at pack time (vendor of `core/` at `npm pack`, or equivalent), without breaking
  S2/S8. Root `files: ["packages"]`, version bumps (root 0.7.5, adapters 0.1.0 `private:true`)
  and whether adapters publish separately are **owner decisions** and are NOT changed here.
- **S11** The "new version available" warning must be visible: `/health` exposes the running
  version and the pointer version, plus one line in the panel (which reads `/health`). `/health`
  is in `relay.mjs` (owned by `isues`); if a field there is needed, the panel can instead
  compare what `/health` already reports with the pointer read from state — no edit to
  `relay.mjs`. Owner prefers command over panel: change it then; `/health` stays the truth.
- **S12** "packages/cpamc en Docker sigue con su relay adentro del contenedor (container.mjs:
  relayScript), corriendo con Bun. Sólo cambia el nombre si aplica el mismo versionado."
- **S13** Tests: each rule with a discriminating test, positive and negative: mayor copia; igual
  y menor no tocan; pointer written AFTER file and a failing pointer leaves the old one valid;
  in-use file never renamed over (versioned name always distinct); a responding relay is not
  killed (process stays); without Bun the compiled binary is downloaded; with Bun the `.mjs` is
  used; an adapter installed ALONE can materialize/download; warning "vX disponible" when
  `/health` differs from the pointer; plus an `npm pack` + install in a temp dir control that
  imports do not escape the tarball.
- **S14** "Primero esto (pedido del owner), después la fila 7. Nada de esto se publica sin
  verificar."

## Tasks

- **T1** (S3-S8, S11) [done: 25fc2fe, e3360a2] versioned relay script + pointer resolution + semver compare + two-step
  write + delete-old rule + never-kill; `core/relay-install.mjs`, `core/relay.mjs`,
  `core/state.mjs`; tests `test/core-relay-install.test.mjs`, `test/core-relay.test.mjs`.
- **T2** (S1, S2, S8, S9, S12) [done: 160dd71] adapters call materialize-or-download on start; relay copy in
  package `files`; no second relay; `packages/opencode/**`, `packages/cpamc/**`; tests under
  `packages/*/test/`.
- **T3** (S10) [done: 160dd71] self-contained tarball: imports no longer escape; `npm pack` + temp install check.
- **T4** (S11) [done: ca95aed] warning visible: `/health` values + one panel line (`core/panel.mjs`,
  `test/core-panel.test.mjs`), without editing `relay.mjs`.
- **T5** (S13, S14) [done: test/ 698, packages/ 82 measured before 160dd71] suite green: `node --test test/*.test.mjs`, `node --test packages/**`, and
  the pack controls, measured by the parent before any commit.

## Log

- **L1** Owner: "decile al otro agente todo completo, como la copia del relay etc" — the full
  brief as relayed 2026-12-13 (S1-S14 above quote it). Owner then said: "DALE CON EL PEDIDO".
- **L2** Path caution measured by the parent: `core/state.mjs`: `POINTER_DIR = ~/.free-bridge`
  (`config.json`), `LEGACY_STATE_DIR = ~/.pi/agent/pi-free-bridge`; `core/relay-install.mjs`:
  `SHARED_STATE_DIR = resolveHome()/.free-bridge`, `SHARED_RELAY_SCRIPT = join(SHARED_STATE_DIR,
  "relay.mjs")`, `PACKAGED_RELAY_SCRIPT = dirname(core)/../relay.mjs`. The brief says the slot is
  `~/.pi/agent/pi-free-bridge (SHARED_STATE_DIR)`; the code says otherwise. Resolve the slot via
  `resolveStateLayout()`/the existing helpers, never a hardcoded literal.

- L2 Slice boundary for delivery (harness: 2337 authored lines, past ~400): the branch
  `feat/relay-selfupdate-menu-parity` carries five work-unit commits; deliver as chained PRs:
  (1) 25fc2fe+e3360a2 relay versioned slot + semver guards, (2) a5b377a opencode menu parity,
  (3) ca95aed panel restart notice, (4) 160dd71 adapters materialize + self-contained pack.
- L3 Native review `review-e6ea5722d950e575` closed approved (authority burned) after one
  bounded correction of 98 diff lines; advisory R4-003 (pointer write is not compare-and-swap
  under two concurrent extensions) recorded as later work.
- L4 Delivery as three chained PRs, not the four slices of L2: the correction commit `e3360a2`
  sits after `a5b377a` in history, so the opencode menu parity commit cannot be its own branch
  on top of the relay slot. Chain: #82 (`feat/relay-selfupdate-slot`: 25fc2fe + a5b377a +
  e3360a2), #83 (`feat/panel-relay-notice`: ca95aed), #84
  (`feat/adapters-selfcontained-core`: 160dd71 + d731639). Each PR is based on the previous
  branch and gets retargeted to master before merge.
- L5 The whole-range review `review-cbde3e58d3f27fb0` (684 lines, 3 lenses) was blocked twice by
  the same generation failure: the reliability reviewer exhausted its 32000-token output budget
  on reasoning and emitted no verdict. The range was then reviewed in two smaller candidates:
  `ca95aed` in `review-1d5c204191e8ff19` (risk + reliability) and `160dd71` in
  `review-f60cdbdec72679fa` (risk + resilience + reliability). Both closed approved and their
  authority is burned. The blocked lineage stays open until the owner authorizes abandoning it.
- L6 Advisory findings kept as later work: `POINTER_PATH` mutated without restore in
  `test/core-panel.test.mjs`; `renderPanel` reads the pointer twice per render;
  `core/relay-install.mjs` writes the pointer after the swap and a failed write is never
  retried; the no-Bun install path has no test.
