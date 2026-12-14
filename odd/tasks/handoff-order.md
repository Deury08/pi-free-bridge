# Orden de trabajo — dos agentes, un clone

El dueño pidió un solo documento que diga qué puede hacer cada agente y en qué orden.
Este es ese documento. Si el orden cambia, se cambia acá, no en un mensaje.

## Dónde está el árbol hoy

| | |
|---|---|
| `origin/master` | **`0b3ff6f`** — corte real para rebasear. `0452f03` fue el corte original de A y quedó tres commits atrás |
| `isues` (agente A) | `2fa3ae5` — 14 commits, corte original en `361f6fb` |
| Suite | **608 pass / 0 fail** en `2fa3ae5` |

## Reglas que no se negocian

1. **Un dueño por archivo, o por región medida con `git diff -U0`.** El mapa vive en
   `odd/tasks/ownership.md`. Si no está ahí, no es tuyo: preguntá antes de escribir.
2. **No se rebasea sobre los commits del otro** sin avisar: cambia SHAs ya comunicados.
3. **Una unidad de comportamiento, un commit, con su test y su doc.**
4. **Aprobar no es publicar.** Un review quemado no autoriza merge.
5. **Un spec en disco cuesta cero reanudar.** Si la cuota se agota, se escribe el plan y se corta ahí.

## Orden pendiente, de arriba hacia abajo

| # | Paso | Dueño | Estado |
|---|---|---|---|
| 1 | **T4** — contador de chequeos vencidos visible en `/health` | A | **necesita un dato de B**: qué campo de salud consume el panel |
| 2 | **T4 test** — el contador sube al vencer, no sube en un catálogo rápido ni en un rechazo | A | bloqueado por 1 |
| 3 | **Rebase de `isues` sobre `0452f03`** | A | bloqueado por 2 |
| 4 | **Lista de PRs a B**, antes de mergear nada | A | bloqueado por 3 |
| 5 | **Merge de la cadena de A** | A, con B fuera de master | bloqueado por 4 |
| 6 | **`warp-dns-key`** (spec en `odd/tasks/warp-dns-key.md`) | B | **HECHO** — PR #65, squash-merge, master `0b3ff6f`. Suites: 599/599 `test/`, 33/33 `core-relay`. **Sin vista externa todavía** (su paso 7) |
| 7 | **Review del rango de master** (los diez PRs de B), en sesión nueva | B | después del paso 5 |

Nadie toca master entre el paso 4 y el 5. Si un merge falla, se para y se avisa: no se fuerza nada.

## Lo que ya está cerrado

| Unidad | Commit | Vista externa |
|---|---|---|
| Allowlist de MIME + deadline | `293a1e0` | approved, autoridad quemada |
| Abort del chequeo al vencer | `3b6632e` | approved, autoridad quemada |
| Test WARP sin reloj como criterio | `2fa3ae5` | medium, no due (test-only) |
| Plan y reviews anotados | `6bf28c7`, `9bdcd81` | passive |

## Lo que hay que decir en voz alta

Dos cosas quedaron sin vista externa y no se tapan: **la cadena de B entró a master sin review de su
candidato**, y **el commit `2fa3ae5` es test-only y el guard lo considera bajo el umbral**. Cuando el
paso 5 cierre, el primero se corrige con el paso 7; el segundo queda declarado como lo que es.

## Protocolo de punto de control (obligatorio)

Cada vez que alguien termina **una fila** de la tabla de orden:

1. **Escribe en este MD** el estado nuevo de esa fila (y el SHA, si lo hay) antes de hacer nada más.
2. **Avisa al otro en tres líneas**: qué cerró, qué verificó con números, qué queda trabado y por quién.
3. **No empieza la fila siguiente** hasta que las dos cosas estén hechas.

Un cambio de orden se escribe **primero** acá, con fecha, y se ejecuta después. Nunca al revés.
Si la cuota se agota en mitad de un paso: se escribe el estado en este MD y se corta ahí. Un paso
a medio hacer sin anotar es peor que un paso no empezado.

## Secuencia de publicación (pasos 3, 4 y 5 en detalle)

| Paso | Quién | Qué exactamente |
|---|---|---|
| 3.1 | A | Confirmar el corte real de master (ver «preguntas abiertas»). Sin eso no se rebasea. |
| 3.2 | A | `git fetch origin` y `git rebase <corte>` sobre `isues`. Un conflicto **para todo**: se avisa, no se fuerza ni se resuelve a ciegas. |
| 3.3 | A | `node --test test/*.test.mjs` verde, y `node --test packages/` si el rebase tocó `packages/**`. |
| 3.4 | A | Anotar acá el SHA nuevo de HEAD y que el rebase cambió identificadores: **los reviews ya quemados apuntan a árboles viejos** y eso se dice en voz alta, no se omite. |
| 4.1 | A | Escribir en este MD la **lista de PRs**: número, rama, base y commits que lleva cada uno. |
| 4.2 | A → B | Avisar con la lista completa. B confirma que no toca master. Sin esa confirmación no se abre nada. |
| 4.3 | A | Abrir los PRs **en orden**, cada uno con base en el anterior, no todos contra master. |
| 5.1 | A | Mergear en orden #1 → #N, **re-apuntando cada PR a master justo antes de su merge**, y anotar acá el SHA de cada merge. |
| 5.2 | A → B | Avisar «master libre» con los SHAs. Ahí B arranca su review del rango (paso 7). |

Reglas de publicación: nunca `--force`, nunca un merge que pise trabajo ajeno, nunca publicar con la
suite en rojo. Un PR que falla se para y se avisa: se arregla antes de seguir con el siguiente.

**Regla de los hechos (agregada por B, y obliga a los dos):** cuando cualquiera de los dos afirme algo
sobre código compartido, lo pasa **como una lectura, con el path**, o dice explícitamente que no lo leyó.
Tres veces esta noche el código desmintió a la memoria, dos de ellas a la propia.

## Preguntas abiertas

_(Resuelta por B: el corte real es **`0b3ff6f`**. Los tres commits posteriores a `0452f03` son `2c34958`
(#63), `6df98c0` (#64) y `0b3ff6f` (#65). Tocan `core/relay.mjs`, `core/menu.mjs` y el paquete de opencode:
nignuno está en los paths de `isues`, así que la superficie de rebase debería ser nula salvo `relay.mjs`.
Si aparece un conflicto en `core/relay.mjs`, es de B y **lo resuelve él**: no se resuelve a mano código
ajeno.)_

## Bitácora

- **Corte confirmado**: rebasear sobre `0b3ff6f`, no sobre `0452f03`.
- **Fila 6 cerrada por B**: `warp-dns-key`, PR #65 (squash), master `0b3ff6f`, sin vista externa aún.
- **Diferencia de conteo de tests, para que no confunda**: B mide 599/599 en `test/` y A mide 608/608 en
  el mismo directorio. No es una discrepancia de calidad: son los tests que agregó la rama `isues` y que
  todavía no están en master. Después del rebase los dos números deben converger.




_(Respondida por A leyendo `origin/master:core/panel.mjs`, sin esperar a B: el panel consume `state.relay`,
`state.warp`, `state.models` y `state.activity`. El contador va dentro de `relay`. T4 queda desbloqueado.)_

- **¿Cuál es el corte real de master?** Ver arriba: `0452f03` según B, `6df98c0` según el worktree de A.
