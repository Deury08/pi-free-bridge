# pi-free-bridge para opencode

Registra los modelos libres del relay como un provider de opencode y aporta el
menú `/free-bridge` sobre el relay. Comparte `core/*.mjs` con la extensión de Pi
y el adaptador de CPAMC: no duplica relay, control ni modelo de menú.

Si Pi u otro host ya levantó el relay, este adaptador lo encuentra y lo reusa.
Nunca arranca un segundo.

## Instalar

Un plugin de opencode es un **directorio con su `package.json`**, no un archivo
suelto. Alcanza con dejarlo en el directorio de plugins:

```
~/.config/opencode/plugins/pi-free-bridge/
├── package.json
└── index.js
```

Ese directorio es un paquete propio que depende del adaptador publicado. Su
`package.json`:

```json
{
  "name": "pi-free-bridge-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "main": "index.js",
  "dependencies": {
    "opencode-free-bridge": "^0.8.8"
  }
}
```

`index.js`:

```js
export { default } from "opencode-free-bridge";
```

E instalá la dependencia ahí adentro:

```bash
cd ~/.config/opencode/plugins/pi-free-bridge && npm install
```

El paquete trae su propio `core/` y su `relay.mjs`, así que no necesita el repo
al lado: cada vez que lo actualizás con `npm update`, arranca con el relay de esa
versión.

Después **reiniciá el servicio de opencode**, porque arrancó antes del plugin y
tiene el estado viejo:

```bash
opencode service restart
```

No hace falta tocar `opencode.json`: opencode descubre los plugins del
directorio por su cuenta.

## Verificar

```bash
opencode models | grep pi-free-bridge     # diez modelos, prefijo incluido
opencode run --model pi-free-bridge/big-pickle "Respondé solamente: ok"
```

Si `opencode models` no los muestra y `opencode plugin list` tampoco lo lista,
mirá el arranque con logs: ahí aparece la línea `loading plugin` con la ruta del
plugin. (Que `plugin list` lo omita es una rareza del comando, no del plugin:
los modelos y las corridas son la prueba de que carga.)

## Qué registra

| Pieza | Valor | De dónde sale |
| --- | --- | --- |
| id del provider | `pi-free-bridge` | estable: cambiarlo renombra lo que el usuario ya eligió |
| paquete | `@opencode/ai/providers/openai-compatible` | el relay habla esa superficie |
| base URL | `http://127.0.0.1:8788/v1` | del core, nunca escrita dos veces |
| API key | `public` | del core (`core/relay.mjs`) |
| modelos | un modelo por cada libre del catálogo | `GET /models` del relay |

Tres reglas del catálogo que importan:

- **No se pudo leer** (relay caído, 429): no se borra nada de lo ya registrado.
  Un 429 no es un catálogo vacío.
- **Vacío**: no se inventa un provider con cero modelos.
- **Se aplicó**: el picker queda igual al catálogo, incluido dar de baja un
  modelo que el relay dejó de publicar.

## Manejo del relay

Todo por HTTP, con resultados distintos y sin tirar excepciones:

| Acción | Respuestas posibles |
| --- | --- |
| estado (`GET /health`) | `healthy` con el payload, o `absent` |
| reciclar WARP (`POST /warp/recycle`) | `recycled`, `refused` (con el motivo del relay), `unreachable` |

Las constantes y la implementación no son propias: salen de `core/control.mjs`,
compartido con el adaptador de CPAMC. Un solo relay, una sola copia del código.

## Probar sin tocar tu config

opencode respeta `OPENCODE_CONFIG_DIR`, así que podés probar en un directorio
aislado con `plugins/` y un `node_modules` que apunte al de opencode:

```bash
mkdir -p /tmp/oc-test/plugins
ln -s ~/.config/opencode/node_modules /tmp/oc-test/node_modules
# copiá el plugin a /tmp/oc-test/plugins/pi-free-bridge/
OPENCODE_CONFIG_DIR=/tmp/oc-test opencode models | grep pi-free-bridge
```

## Tests

```bash
node --test packages/opencode/test/
```

44 casos: registro del catálogo, las tres reglas de arriba, las tres respuestas
del reciclado, el reuso del relay, la ausencia de código de migración, el entry
point que opencode carga y la paridad del menú compartido con el panel.

## Menú

opencode no trae menú propio, así que el puente aporta uno: `/free-bridge` en el
prompt, `/relay` como alias para quien aprendió la forma vieja, y la entrada
**Puente** en la paleta de comandos. Todas abren el mismo diálogo con el modelo
compartido `core/menu.mjs` (el mismo que usa Pi; CPAMC todavía no renderiza menú,
sólo escribe `config.yaml`, con el plugin Go diferido en T9 de
`odd/tasks/multi-host-bridge.md`).

| Acción | Qué hace |
| --- | --- |
| Instalar / actualizar relay | Deja el `relay.mjs` del paquete en el slot versionado compartido; no reinicia un relay que esté respondiendo |
| Estado del puente | Relay, WARP y egress ahora mismo |
| Diagnóstico | Configuración, puerto, versión y lo necesario para pegar en un issue |
| Modo de WARP | `off`, `auto` u `on`: **si** se usa WARP; aplica en la próxima petición sin reiniciar |
| Reparto de salidas WARP | `default`, `fifo` o `parallel`: **cuál** salida sale en cada petición; marca la actual como `(actual)` y aplica en la próxima petición |
| Tope de salidas WARP | Entero `1..64` para `warpMaxExits`: cuántas salidas del pool puede usar el relay; aplica en la próxima petición |
| Pool del proxy WARP | Entero `1..64` para `pool_size` en la config de `warp-minimal`; conserva las demás claves y aplica cuando el proxy reinicia o arranca |
| Instalar / actualizar WARP | Pide confirmación, descarga y verifica la última release de `warp-minimal`; es la única acción que detiene el proxy |
| Reciclar WARP | Pide confirmación y rota los exits; las llamadas en curso pueden cortarse |
| Protocolo | `v1` o `v2`: qué headers viajan al upstream; aplica en la próxima petición |
| Modelos | Lista los modelos gratis que publica el catálogo del relay |
| Refrescar sesión | Relee el catálogo y lo republica en la sesión si el host aporta el publicador; sin publicador devuelve el aviso de dependencia faltante en lugar de fingir el refresco |

Debajo de las acciones, fuera de los sectores, hay una fila que no es una acción:
**Panel web: http://127.0.0.1:8788/panel**. Abre el panel en el navegador de
forma best-effort (`xdg-open`, `open` o `cmd start`) y siempre muestra la URL,
también en máquinas sin interfaz.

Las acciones no viven acá: son las de `core/menu.mjs`, que lee y escribe la misma
configuración que el relay y que el panel. Este adaptador sólo muestra el modelo
y repite lo que devuelven, sin inventar un resultado: si el relay se niega, el
toast dice exactamente lo que dijo el relay. Los valores de tope y pool fuera de
`1..64` se rechazan sin escribir; la escritura es atómica (temporal + rename).

El reparto de salidas es un valor **guardado**: `menuChoice` lo lee de la misma
configuración que usa el relay, la opción vigente aparece como `(actual)` y un
archivo que nunca guardó nada se lee como `default`. El relay relee la config en
cada petición, así que el cambio no necesita reiniciar nada.

El menú necesita el archivo `tui.js` junto a `index.js` en el directorio del
plugin: opencode descubre la parte TUI por directorio y resuelve el punto de
entrada por nombre de archivo, sin mirar `package.json`.

## Panel web

El panel se sirve en `http://127.0.0.1:8788/panel` (el puerto del relay) sin abrir
puertos nuevos y se refresca cada 2 segundos leyendo `/health`. Muestra egress
actual, salidas WARP, parqueadas, modo/reparto y controles de tope de salidas y
pool del proxy; el detalle de cada vista y de las variables `RELAY_PANEL_PORT` /
`RELAY_PANEL_HOST` está en el [README principal](../../README.md#el-panel-del-puente)
y en [`docs/tecnico.md`](../../docs/tecnico.md).
