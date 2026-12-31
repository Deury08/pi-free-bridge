# El ledger por IP

## Se parquea una dirección, no un exit

El relay recuerda qué direcciones de egreso el gate rechazó, en un JSON que se
lee al arrancar y se reescribe en cada parqueo. Cuando el gate devuelve 429 y la
credencial del intento prueba qué salida la sirvió, el relay parquea esa salida
(`parkWarpExitOn429`): el `Proxy-Authorization` del intento nombraba un exit, así
que la dirección que respondió se sabe sin adivinar. Se guarda por **IP**, no por
exit (`quotaEgressKey`), porque la IP es lo que el gate castiga: un exit rota y
puede volver con otra dirección, y una dirección puede reaparecer en otro exit.
Una salida sin dirección nombrable no parquea nada, porque esa entrada no la
podría casar ningún request posterior; el egress local, que no tiene IP de
salida nombrable, usa la clave `local` y además guarda en `local_ip` la IP
pública que consiguió el `429` (echo best-effort al parquear). El parqueo local
se revalida al arrancar y cada cinco minutos mientras siga vivo: si la IP
pública cambió, el parqueo se levanta y la entrada se borra. Un echo que no
responde no levanta nada.

El campo es `parked_until`, un instante **absoluto** en milisegundos
(`parkQuotaEgress`). No existe `reset_at` en el relay: el proxy no interpreta
cuotas y no conoce ese concepto, sólo entrega tráfico. Lo que sabe el relay nace
de un `retry-after` que parseó, más el margen de siempre.

## El archivo

`<stateDir>/quota-ledger.json`, o `RELAY_QUOTA_PATH` si el operador lo fijó
(`quotaLedgerPath`). En el layout canónico es
`~/.free-bridge/quota-ledger.json`; el relay lo fija por entorno cuando el
layout es canónico y no hay override. El archivo es:

```json
{"version":1,"egresses":{"<ip-de-egreso>":{"prefix64":"…","exit_id":"…","parked_until":0,"observed_at":0,"reason":"gate_429","hits":1,"parked_by_model":{"<modelo>":0}}}}
```

`prefix64` lo deriva el relay (`quotaPrefix64`) y `hits` cuenta cuántas veces se
parqueó la misma dirección. `parked_by_model` es opcional: guarda un deadline
absoluto por modelo cuando el parqueo es de ese modelo y no de toda la IP. Un
archivo malformado, de otra versión o ilegible se lee como ledger vacío: es una
caché, y perderla no puede fallar un request.

## Parqueo por modelo

Un `429` atribuido a un modelo puede parquear sólo ese modelo en la dirección:
`parked_by_model` guarda `modelo → instante absoluto` y deja `parked_until`
intacto para que los demás modelos sigan usando esa salida. Sin modelo, el
parqueo es global como antes. Un deadline sólo se extiende, nunca se acorta
(`parkQuotaEgress` conserva el mayor).

Hay un tope de **5 modelos parqueados por IP** (`MAX_PARKED_MODELS_PER_IP`). Al
agregar un modelo nuevo con la lista llena, se evicta el deadline más cercano a
vencer; el mapa no crece sin límite por una sola dirección.

## Las direcciones se reutilizan: no se poda por exit

Una entrada que nombra una salida que ya no está sigue vigilando la dirección y
se conserva (`pruneQuotaLedger` sólo mira el reloj, nunca el exit). Una dirección
reciclada vuelve castigada sin importar el `exit_id`, así que el parqueo por IP
sigue siendo correcto y la entrada vieja sigue sirviendo. Lo único que se
descarta es un parqueo vencido (global o por modelo), y sólo al reescribir el
archivo (`writeQuotaLedger`, `loadQuotaLedgerAtStartup`): la expiración es una
comparación contra el reloj, no un evento de borrado. Una entrada sobrevive
mientras conserve un parqueo global o por modelo vivo.

## Un parqueo vencido deja de contar en la lectura

`/health.quotaLedger` informa `parked`, `parkedLive`, `nearestResetInMs` y `path`
(`quotaLedgerHealth`, que se apoya en `nearestQuotaReset`). Ambos contadores
filtran por reloj al leer (y cuentan parqueos globales y por modelo), así que un
parqueo vencido no cuenta aunque el archivo todavía lo tenga. `parkedLive` cuenta
sólo los parqueos cuyo exit sigue en el pool; `null` significa que el pool no
respondió —no saber no es lo mismo que saber que no hay— y `0` que respondió con
la lista vacía.

## Un egreso parqueado se omite, nunca se intenta

El carril gratuito descarta los parqueados antes de elegir (`freeRoundOrder`, con
`isEgressParked`), y `chooseWarpExit` hace lo mismo al preferir. El ledger evita
redescubrir direcciones quemadas; no es una fuente de veredictos, nunca se
fabrica un rechazo desde él. Sin ninguna salida limpia hay igual un último
intento real por el último candidato del orden, y lo que responda se entrega tal
cual. Las decisiones están en
[`odd/tasks/warp-per-exit-quota.md`](../odd/tasks/warp-per-exit-quota.md).
