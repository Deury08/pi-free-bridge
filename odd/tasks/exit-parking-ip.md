# Unidad: el parqueo de salidas debe morir con la IP que lo causó

L1 (pedido del dueño, verbatim): «también el modo auto debería ser auto realmente, parquear la ip
local pero monitorear si cambia la ip para verificar si tiene cuota disponible nuevamente, no sé si
me entiendes»

L2 (verbatim, el mismo defecto dicho antes): «cuando cambio la ip local no debería quedar parqueada,
esto no lo he probado pero esto debería estar»

## El defecto

El parqueo se guarda por salida y por tiempo (`parkedUntil`, 3610 s para un 429). El tiempo es una
**suposición** sobre cuándo vuelve la cuota. Cuando la salida se rota y obtiene una IP pública nueva,
la cuota nueva existe **ya**, no en 3610 s — y la salida sigue parqueada, así que el relay se niega a
usar una IP que sí tiene cuota. El modo auto no es auto: obedece un reloj en vez de observar el hecho.

## Specs

**S1.** El parqueo se ata a la **IP pública** observada cuando ocurrió el 429, no sólo a la salida.
Un parqueo sólo puede impedir el uso de una salida mientras esa salida siga mostrando la misma IP.

**S2.** Cuando la IP de una salida parqueada **cambia**, el parqueo se levanta sin esperar al reloj y la
salida vuelve a ser candidata en el mismo orden de preferencia que tenía antes de parquearse.

**S3.** Si la IP no cambia, el parqueo sigue vigente: el modo auto no reintenta contra la misma IP
condenada en cada request. Un guard que reintenta siempre es un guard que no paraquea nada.

**S4.** El levantamiento por cambio de IP y el levantamiento por vencimiento del reloj son
**independientes**: cualquiera de los dos devuelve la salida, y ninguno necesita al otro.

**S5.** Si la IP no se puede observar, el comportamiento es el de hoy: rige el reloj. Nada de este
cambio puede dejar una salida parqueada para siempre por una lectura que falló.

**S6.** `/health` muestra, por salida parqueada, la razón del parqueo (IP cambiada / reloj vigente), para
que "está parqueada" no sea una caja negra.

## Tasks

- T1 — guardar la IP junto al parqueo y compararla al elegir salida (S1, S2).
- T2 — no reintentar contra la misma IP; reloj intacto como respaldo (S3, S4).
- T3 — fail-open a la conducta actual cuando la IP es desconocida (S5).
- T4 — surfacear la razón en `/health` (S6).
- T5 — tests: IP igual no levanta, IP distinta levanta, IP desconocida rige el reloj (S1-S5).

## Log

- L1, L2: pedidos del dueño en esta sesión. Sin implementar todavía.
- Nota de diseño: esto **no** es lo mismo que el contador de chequeos vencidos (T4 de
  `relay-mime-allowlist.md`), que es diagnóstico. Esta unidad cambia **rutas**: es riesgo de ítem 3
  (camino compartido con todo el tráfico) y merece su propia review cuando aterrice.

## Fuente de la dirección: la superficie de WARP (acordado con el agente de WARP)

El relay **no** sale a internet a averiguar la dirección. El proxy ya la publica.

- `GET /exits` → array de `ExitFact`; `GET /exit/<id>` → un objeto.
- Campos: `id`, `state`, `served`, `streams`, `created_at`, `cooldown_until`,
  `in_use_since`, `ip`, `family`, `observed_at`, `trace{ok,error,at}`.
- `ip` es la dirección que ve Cloudflare (línea `ip=` del trace), **no** la del túnel.
- Épocas en segundos; `0` significa "no aplica", nunca 1970.

**Los tres estados de "no lo sé", y no son el mismo** (esto es lo que hay que codificar bien):

| Estado | Qué se ve |
|---|---|
| (a) nunca observado / no intentado | `ip`, `family`, `observed_at` y `trace` **ausentes** |
| (b) intentado y falló, sin caché | `ip` ausente, `trace` presente con `ok:false` |
| (c) intentado y falló, **con caché vieja** | `ip` **presente** con `trace.ok === false` |

**El caso (c) es una dirección VIEJA, no una fresca.** Es el que casi todos los consumidores tratan
mal. Regla para el parqueo: **sólo se actúa sobre una observación fresca** (`trace.ok === true`); en
(a), (b) y (c) rige el reloj, exactamente como antes (S5).

**Regla de oro del proxy:** consultar la capacidad en `/health` **antes** de pedir `/exits`. Una
petición a una ruta inexistente cae en el catch-all, el pool culpa a la salida que la llevó y esa
salida queda 30 minutos en castigo. `relay.mjs` ya lo cumple: `warpExitsCapability(...) !== "structured"`
en los tres puntos de uso, cacheado y cacheando también la ausencia.

Todo lo anterior está citado por el agente de WARP desde el código (`main.go`, `facts.go`, `types.go`).
La URL del trace (`https://1.1.1.1/cdn-cgi/trace`) queda **sólo** de su lado: el relay deja de
importar `WARP_TRAFFIC_URL` cuando borre su lectura propia.

## Resolución (cierre, no entrega)

**PR #73 cerrado sin mergear.** La fuente de la dirección no existe.

La salida `local` es el camino **directo** del host, sin túnel. Su dirección es la del proveedor de
internet; el proxy de WARP sólo publica sus túneles (`/exits` devuelve `warp-…` y nada más). Pedirle
ese dato es pedirle algo que no tiene: el código nuevo no encontraba ningún fact `local`, se
comportaba como antes y pasaba los tests contra un proxy falso que sí lo publicaba.

**Verificado en el código, y es lo que hace innecesario todo el trabajo:** el parqueo nunca bloquea
un request, sólo cambia el orden.

- `egressOrder` (relay.mjs:537): con `local` parqueado en modo auto → `["warp","local"]`.
- El loop de dispatch (4578+) recorre la cadena con failover: si `warp` no responde, cae a `local`.

**El defecto real, ya acotado:** durante la ventana del parqueo, la salida directa queda detrás
aunque su cuota se haya recuperado. Cuesta velocidad y gasta cuota de WARP sin necesidad. No es una
caída. Si se quiere atacar: acortar el parqueo local, o liberarlo cuando la observación de WARP
muestre una dirección nueva — nunca leyendo del proxy una dirección que el proxy no tiene.

**Regla que queda:** un test verde contra un doble de prueba que publica un dato inexistente no
prueba el arreglo; prueba el doble. Antes de codificar contra un contrato, medir el contrato real.
