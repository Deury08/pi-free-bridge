# Comandos

Tres comandos registrados en Pi: `free-bridge`, `free-bridge-warp-recycle` y
`free-bridge-doctor`. Lo demás se alcanza desde el menú compartido
(`core/menu.mjs`), porque cada comando —alias incluidos— cuesta una entrada de
autocompletado. opencode usa el mismo modelo de menú con `/free-bridge` y el
alias `/relay`.

## `free-bridge`

Abre el menú: Relay (instalar/actualizar relay, estado del puente, diagnóstico),
WARP (modo, reparto de salidas, **tope de salidas WARP**, **pool del proxy
WARP**, instalar/actualizar WARP, reciclar WARP), Red (protocolo v1/v2),
Sesión (modelos, refrescar sesión) y, al final, el enlace **Panel web:
http://127.0.0.1:8788/panel**. Elegir el enlace abre el panel en el navegador de
forma best-effort (`xdg-open`, `open` o `cmd start`) y siempre muestra la URL.
No cuesta nada y no para nada.

Las acciones de WARP nuevas escriben la misma configuración que el panel: el
tope (`warpMaxExits`, entero 1..64) aplica en la próxima petición; el pool
(`pool_size`, entero 1..64) aplica cuando el proxy WARP reinicia o arranca. Los
valores inválidos se rechazan sin escribir.

## `free-bridge-warp-recycle`

Recrea el túnel ahora mismo: recuperación manual cuando un 429 se come los
turnos. Cada ejecución quema enrollments —`/recycle` vuelve a registrar cada
exit del pool, y un enrollment es lo único que el proxy no puede devolver—. El
mismo barrido corre solo en el request siguiente a un 429. Es el mismo cuerpo
que la acción «Reciclar WARP» del menú y el botón del panel.

## `free-bridge-doctor`

Informa el estado: provider, modelos registrados, session id, bun, relay, WARP,
target, upstream y los modelos descartados por no ser free. No es de sólo
lectura: repara la entrada `oc-sdk-zen/*` de `enabledModels` en `settings.json`
si falta, y lo informa como `scope: repaired` (aplica en el próximo arranque,
porque Pi lee el scope una sola vez; `PI_FREE_BRIDGE_SELF_REPAIR=0` la desactiva).

## Instalar/actualizar WARP (dentro del menú)

No es un comando: vive en `/free-bridge` → **WARP → Instalar / actualizar
WARP** en el menú compartido (Pi y opencode). Descarga la última release
publicada y reemplaza el archivo, sin preguntar si «ya estás al día». Es la
**única** acción que detiene el proxy, porque el binario se reemplaza debajo del
proceso que sirve. Antes de tocar nada muestra el costo —dos enrollments, 3-5 s
sin servicio, egress nuevo y cada entrada estacionada dejando de coincidir con
un exit vivo— y pide confirmación. Si el binario nuevo no se identifica, no
cuenta como éxito: no se escribe registro.

El relay script y WARP no se confunden: la auto-actualización del relay
materializa `relays/relay-<versión>/` y nunca mata un relay que responde; el
panel y el menú muestran el aviso de versión disponible hasta el próximo
reinicio.

## Por qué la asimetría

El proxy es compartido entre sesiones de Pi y **nada lo detiene
automáticamente** — ni al cerrar una sesión, ni al recargar, ni al desactivar
WARP. Dejarlo vivo cuesta cero; apagarlo por error le corta el servicio a otra
sesión, así que el único apagado es un acto explícito: reemplazar el binario.
