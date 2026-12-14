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
