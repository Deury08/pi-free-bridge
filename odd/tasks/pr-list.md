# Lista de PRs — isues sobre 0b3ff6f

Verificado por A: **638/638** en `test/` (exit 0), `origin/isues-final` = `5bf0eda`, 24 commits, sobre `0b3ff6f`.
Parse verificado por ambos, commit por commit: **uno solo** de los 24 tiene `relay.mjs` roto, `3d2d5a2`
(la allowlist), reparado por el commit siguiente. Ninguna frontera de PR cae en él.

## Rebanadas CONTIGUAS

| PR | Pos | Boundary | Contenido real | Riesgo |
|---|---|---|---|---|
| 1 | 1-6 | `dfcdd50` | issues #38 #41 #40 #39, warp readiness, reintento de catálogo vacío | 3 |
| 2 | 7-9 | `a215de4` | mapa de propiedad, arreglo del runner, cierre del slice | 3 |
| 3 | 10-15 | `e2ecb2c` | allowlist MIME, deadline, abort, docs del review, test del reloj, **y la reparación del cierre** | 3 + 4 |
| 4 | 16-19 | `4c920d5` | documentos de orden entre agentes | ninguno |
| 5 | 20-21 | `04c7e25` | contador de chequeos vencidos en `/health` | 3 |
| 6 | 22 | `3dadc72` | spec del parqueo por IP | ninguno |
| 7 | 23-24 | `5bf0eda` | el cierre (duplicado seguro) y este documento | ninguno |

## Nota obligatoria para el cuerpo del PR 3

La dirección inversa **NO** se enforça upstream: `flint-v1.1-free`, que declara sólo texto, **acepta un
PNG sin rechazarlo**. El guard no avisa de eso. Un revisor que lea únicamente la allowlist va a asumir
una simetría que no existe.

Además: el spec del contador de vencimientos que viaja en esta rebanada es **hacia adelante** — está
escrito antes de que el contador llegue, en un PR posterior. No buscar ese código acá.

Aviso para quien biseque dentro del PR 3: `3d2d5a2` rompe `relay.mjs` (el árbol acumulado no parsea)
por un commit, y la reparación está en la misma rebanada. Es el error de posición de una unión aditiva.

## Cambio de orden — registrado antes de ejecutar

Movimiento 1: `b6d1074` (fixtures de stderr de B) pasó de la posición 23 a la 6, tras `d66a1fc`.
Movimiento 2: la reparación del cierre pasó de la punta a la posición 12, tras el commit de la allowlist.

Corrección que queda como regla: revisar con `node --check` **todos los archivos que comparten el camino**,
no el que a uno se le ocurre. B revisó `core/relay.mjs` y el roto estaba en `relay.mjs`.

## Publicado

| PR | Rama | Boundary | URL |
|---|---|---|---|
| 1 | pr/1-open-issues-38-41-40-39 | dfcdd50 | https://github.com/Deury08/pi-free-bridge/pull/66 |
| 2 | pr/2-catalog-retry-and-test-env | a215de4 | https://github.com/Deury08/pi-free-bridge/pull/67 |
| 3 | pr/3-mime-allowlist | e2ecb2c | https://github.com/Deury08/pi-free-bridge/pull/68 |
| 4 | pr/4-warp-test-determinism | 4c920d5 | https://github.com/Deury08/pi-free-bridge/pull/69 |
| 5 | pr/5-expired-check-observability | 04c7e25 | https://github.com/Deury08/pi-free-bridge/pull/70 |
| 6 | pr/6-parking-ip-spec | 3dadc72 | https://github.com/Deury08/pi-free-bridge/pull/71 |
| 7 | pr/7-closure-and-pr-list | 5bf0eda | https://github.com/Deury08/pi-free-bridge/pull/72 |

Cada PR tiene base en el anterior; el 1 en master. Nada mergeado todavía.
