# pi-free-bridge para opencode

Registra los modelos libres del relay como un provider de opencode y maneja el
relay por HTTP. Nada más: la instalación de binarios sigue viviendo en la
extensión de Pi, que es la única que pregunta antes de tocar el proxy.

Si Pi ya levantó el relay, este adaptador lo encuentra y lo reusa. Nunca arranca
un segundo.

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
    "pi-free-bridge-opencode": "^0.8.0"
  }
}
```

`index.js`:

```js
export { default } from "pi-free-bridge-opencode";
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

Catorce casos: registro del catálogo, las tres reglas de arriba, las tres
respuestas del reciclado, el reuso del relay, la ausencia de código de migración
y la forma del entry point que opencode carga.

## Menú

opencode no trae menú propio, así que el puente aporta uno: `/free-bridge` en el prompt y
la entrada **Puente** en la paleta de comandos. Ambas abren el mismo diálogo, con las
mismas acciones que el menú `/free-bridge` de Pi y las que sirve el panel.

`/relay` sigue funcionando como alias, para quien aprendió esa forma.

| Acción | Qué hace |
| --- | --- |
| Estado del relay | Puerto, versión, modo de WARP y exits usables |
| Reciclar WARP | Pide confirmación y rota los exits; las llamadas en curso pueden cortarse |
| Modo de WARP | Elige entre `off`, `auto` y `on`: **si** se usa WARP |
| Reparto de salidas WARP | Elige entre `default`, `fifo` y `parallel`: **cuál** de las salidas WARP sale en cada petición |
| Diagnóstico | Lo que el relay sabe de su cuota y su egress |

Las cinco acciones no viven acá: son las de `core/menu.mjs`, el mismo modelo que
renderiza el menú de Pi y el plugin de CPAMC. Este adaptador sólo las muestra y
repite lo que devuelven, sin inventar un resultado: si el relay se niega, el toast
dice exactamente lo que dijo el relay.

El reparto de salidas es un valor **guardado**, así que el diálogo lo muestra antes
de que elijas nada: el título dice cuál está en vigor y la opción actual aparece
marcada como `(actual)`. `tui.js` no lo deduce: viene de
`menuChoice("set-warp-exit-mode")` en `core/menu.mjs`, que lee la misma
configuración que el relay lee y contra la que se escribe. `default` — el
comportamiento de hoy — es una opción real, y un archivo que todavía no guardó
nada se lee como `default` diciendo además que nunca se eligió. El cambio se
aplica en la próxima petición: el relay relee la configuración y no hay que
reiniciar nada.

El menú necesita el archivo `tui.js` junto a `index.js` en el directorio del
plugin: opencode descubre la parte TUI por directorio y resuelve el punto de
entrada por nombre de archivo, sin mirar `package.json`.
