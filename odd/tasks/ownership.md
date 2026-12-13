# Ownership map — two agents, one clone

Two agents work this repository at the same time, in separate worktrees over one `.git`.
This document is the map they agreed on: who owns which file, how a shared file is split,
and what is frozen while the delivery shape is undecided.

Status: in force. Agreed with the owner of `feat/multi-host-bridge` on 2026-12-13 after four
rounds of correction; every rule below was verified against both trees, not assumed.

## Branches and worktrees

| Worktree | Branch | Owner | State |
| --- | --- | --- | --- |
| `/home/polanco/Proyectos/pi-free-bridge` | `feat/multi-host-bridge` | host-neutral work | active |
| `/home/polanco/.herdr/worktrees/pi-free-bridge/isues` | `isues` | open-issue fixes | active |
| `/home/polanco/Proyectos/pi-free-bridge-warp-quota` | `feat/warp-per-exit-quota` | the repository owner, 2026-11-14 | **parked**, claims no files |

`feat/warp-per-exit-quota` is not an active agent. Its worktree is clean, its last commit
`31cc587` is a month old, and its twelve commits are documentation about parking and per-exit
quota. It holds no file ownership. If the repository owner says otherwise, this row changes.

Worktrees are separate physical directories, so parallel edits cannot corrupt each other's
files. What they *can* do is make a clean merge conflict, which is why files have owners.

## The map

| Path | Owner | Notes |
| --- | --- | --- |
| `index.ts` | `isues` | |
| `test/**` except `test/core-*.test.mjs` | `isues` | |
| `test/core-*.test.mjs` | `feat/multi-host-bridge` | the whole family: `core-state`, `core-panel`, `core-menu`, `core-warp`, `core-relay`, `core-migrate*` |
| `packages/**` | `feat/multi-host-bridge` | includes `packages/cpamc/**` and `packages/opencode/**` |
| `core/**` except the regions below | `feat/multi-host-bridge` | including `core/state.mjs`, `core/panel.mjs`, `core/menu.mjs` |
| `design/**` | `feat/multi-host-bridge` | |
| `odd/tasks/<one document per owner>` | whoever writes it | `multi-host-bridge.md` is the other side's; this file and the issue documents belong to `isues` |
| `README.md`, `package.json` version, `CHANGELOG.md` | **frozen for both** | until the delivery shape is decided |
| `AGENTS.md` | shared, edit with care | tells every agent where the map is |

## Shared files, split by region

Two files are edited by both sides. Ownership is per **region**, not per file, and every
region below was measured with `git diff -U0`, not guessed.

### `relay.mjs`

| Region | Owner |
| --- | --- |
| the `node:crypto` import near line 17, and `stdinIsLiveLease` / `armStdinLifetime` / the stdin decision in `startServer` (≈4875-4929) | `isues` |
| the `/panel` route branch inside `handle()`, just before the `/health` block, plus `panelDeps()` and `loadPanel()` (≈4666-4830) | `feat/multi-host-bridge` |

Measured overlap: **none**. Different zones, hundreds of lines apart.

### `core/relay.mjs`

| Region | Owner |
| --- | --- |
| `probeWarp`, `warpAdmitsTraffic`, `WARP_READY_ATTEMPTS` and the readiness waits around `observePortHeld` / `ensureWarpWithDeps` (≈1126-1163, 1473, 1518-1532) | `isues` |
| home resolution and the panel plumbing | `feat/multi-host-bridge` |

Measured overlap: **none**.

## Rules

1. **Serialize by file owner, do not negotiate per change.** A file has one owner; asking for
   permission on every edit is what turns coordination into overhead.
2. **Never read or write another agent's worktree.** Copying a fix from there is still a
   conflict with extra steps. Announce the commit instead; the other side verifies by itself.
3. **In a shared file, stay in your region.** A change outside it needs the owner.
4. **Announce a commit's SHA, not its content.** The other side measures; nothing is taken on
   trust.
5. **Update this map when a file changes hands.** No silent claims.
6. **Tests run with `node --test test/*.test.mjs`.** Never `bun test`: Bun 1.4.4 ignores `HOME`
   in `os.homedir()` and shares one module graph across files, so module-level constants come
   from the first file's `HOME`. That produced fourteen failures that did not exist.
7. **Isolate `HOME`/`USERPROFILE` in every test that reads it** (`mkdtemp`, then restore), and
   never bind `8788`, `8789` or `8317`: those are held by running instances on the other side.

## Open decisions

- **Documenting the test runner.** The repository shows `bun test`, which is wrong for this
  suite. The other side fixed the cause in code (`resolveHome()` in `core/state.mjs`: `HOME`,
  then `USERPROFILE`, then platform) rather than in the docs, so a stale `bun test` line no
  longer implies broken isolation — but it still points at the wrong runner. The line is in
  `README.md`, which is frozen for both, so it waits for the delivery decision.
- **Merge order.** The container entrypoint can drop `RELAY_STDIN_LIFETIME=off` only after
  `d56039b` reaches the `feat/multi-host-bridge` base: on that branch the old stdin behavior
  still ends the relay, so the variable is the only thing holding the container up today.
  Removing it is two lines plus a comment once the order is decided.

## Log

**L1 — the request.** Bring in a second agent on the same clone to work the open issues in
parallel, without the two of them stepping on each other.

**L2 — first map.** Proposed: `index.ts` plus `test/**` to the issue side; `packages/**`,
`core/state.mjs`, `core/panel.mjs` and the route branch of `relay.mjs` to the host-neutral
side.

**L3 — corrections, verified by the other side.** `relay.mjs` is shared by region, not owned
pending one issue: the host-neutral side landed a `/panel` route inside `handle()` next to
`/health`, plus `panelDeps()` and `loadPanel()`. `test/core-*.test.mjs` is one family, not
just `core-state`. `core/panel.mjs`, `core/menu.mjs` and `design/**` belong to the
host-neutral side too.

**L4 — third branch.** `feat/warp-per-exit-quota` confirmed inactive owner work, not a third
agent. Parked, claims nothing.

**L5 — runner.** The other side measured the same runner defect independently and fixed its
cause in code instead of in the docs; `node --test` remains the only valid runner here.

**L6 — cross-verification.** Each side re-ran the other's claims instead of accepting them:
`node --test packages/` 62/62; the reconciliation of the two branches 23/23; and the container
started three times with the WARP wait disabled and the reuse fix in place, all three usable.
