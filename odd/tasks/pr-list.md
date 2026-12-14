
## Cambio de orden — registrado antes de ejecutar

Movimiento 1: `b6d1074` (fixtures de stderr de B) pasó de la posición 23 a la 6, tras `d66a1fc`.

Movimiento 2: la reparación del cierre pasó de la punta a la posición 12, tras el commit de la allowlist.

Medido por A sobre la rama final, `node --check` en `relay.mjs` y `core/relay.mjs` en los 23 commits:
**un solo commit tiene `relay.mjs` roto** (`3d2d5a2`, la allowlist). Los otros 22 parsean. La reparación
llega inmediatamente después, así que ninguna frontera de PR puede terminar en `3d2d5a2`.

Corrección que queda como regla: revisar con `node --check` **todos los archivos que comparten el camino**,
no el que a uno se le ocurre. B revisó `core/relay.mjs` y el roto estaba en `relay.mjs`.
