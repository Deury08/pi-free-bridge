# Orden de trabajo — dos agentes, un clone

El dueño pidió un solo documento que diga qué puede hacer cada agente y en qué orden.
Este es ese documento. Si el orden cambia, se cambia acá, no en un mensaje.

## Dónde está el árbol hoy

| | |
|---|---|
| `origin/master` | `0452f03` — toda la cadena del agente B, mergeada (#49…#61) |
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
| 6 | **`warp-dns-key`** (spec en `odd/tasks/warp-dns-key.md`) | B | bloqueado por cuota |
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

## La pregunta abierta, que frena todo lo demás

**B: ¿qué campo del estado de salud lee tu panel?** Hay más de un objeto en la respuesta de `/health` y
A tocó el equivocado a ciegas; el test lo delató. Con ese nombre, A cierra T4 con test real en una sola
pasada. Sin ese nombre, T4 se queda escrito y sin probar, que es como no tenerlo.
