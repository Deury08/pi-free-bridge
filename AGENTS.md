# AGENTS.md

Instructions for any agent working in this repository. Read this before your first edit,
and read `odd/tasks/ownership.md` before touching a file you do not already own.

## What this is

`pi-free-bridge` is a Pi extension plus a standalone relay that gives free-tier models to
several agent hosts. The relay `GET /models` catalog is flat: `input: ["text", "image/jpeg"]`
and `limit` at the root. The upstream speaks MIME types; the hosts speak capability tokens.
That difference is load-bearing and has already caused three separate defects.

## Several agents work this clone at the same time

Each agent works in its own **worktree** on its own **branch**. Worktrees are separate
physical directories over one `.git`, so two agents cannot overwrite each other's files.
What they can do is edit the same file on two branches and turn a clean merge into a
conflict, so files are assigned to owners and shared files are assigned by **region**.

- Never read or write another agent's worktree. Not to "check", not to copy a fix.
- Never edit a file another owner holds. If you need a change there, ask its owner.
- In a shared file, stay inside your region. `odd/tasks/ownership.md` lists the regions.
- Do not rebase over another agent's commits to make your branch "cleaner": it rewrites
  SHAs other agents were told about.

## Tests

```sh
node --test test/*.test.mjs      # the suite
node test/settings.mjs           # a standalone script, not a .test.mjs file
```

Never run this suite with `bun test`. Bun 1.4.4 ignores `HOME` in `os.homedir()` and shares
one module graph across files, so module-level constants are computed from the first file's
`HOME`. That turns HOME isolation into an illusion and produces failures that do not exist:
the same tests pass under `node --test`.

Rules that follow from that:

- Any test that reads `HOME` or `USERPROFILE` must isolate it with `mkdtemp` and restore it.
- Do not bind fixed ports someone else may hold (`8788`, `8789`, `8317`). Pick your own.
- Never run `test/container/` without a timeout: it starts Docker.

## Documentación y versiones

`README.md`, `docs/`, los README de `packages/` y `CHANGELOG.md` viven en este repo y se
actualizan junto con el comportamiento que describen (en el mismo commit o en su PR de
docs). La versión de `package.json` raíz y la de cada adaptador sólo se tocan en un PR de
release (`release/...`): el relay raíz y los adaptadores (`opencode-free-bridge`,
`cpamc-free-bridge`) suben a la par, porque cada adaptador vendoriza el `core/` y el
`relay.mjs` de su versión en `prepack`. Nunca en un commit de feature.

## Commits

One work unit per commit, tests and docs with the behavior they describe, Conventional
Commit messages, and the Diff risk line named when a change touches shared code that
behavior nobody asked about also uses. Los commits de una unidad van en la rama de
feature; el PR contra `master` lo mergea quien lo abrió cuando los checks obligatorios
(`unit` y `container-e2e`) pasan. Nada pushea directo a `master`.

## Where the work is recorded

`odd/tasks/<feature>.md` per feature: `## Specs` with numbered `S#` quoting the user
verbatim, `## Tasks` one line each, `## Log` last with the original request as `L1`.
