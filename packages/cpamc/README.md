# pi-free-bridge para CPAMC

Registra los modelos libres del relay en CPAMC y maneja el relay por HTTP. El
mismo código funciona **nativo** (compartiendo el relay de Pi) y **en Docker**
(con su propio relay y su propio WARP adentro).

CPAMC registra proveedores por configuración, no por plugin: no hay API de
plugins de modelo. Por eso el adaptador escribe en `config.yaml`.

## Por qué no usa la Management API

Existe (`/v0/management/*`), pero no es usable: CPAMC hashea en el arranque el
`secret-key` que encuentre en claro, así que el valor guardado ya no autentica y
todo devuelve 401. Adivinar rutas y cuerpos contra un servicio que el dueño tiene
corriendo no es una opción, así que se usa el archivo.

## Qué escribe, y qué no

El adaptador **sólo es dueño de un bloque**, delimitado por dos comentarios:

```yaml
api-keys:
  openai-compatibility:
    # >>> pi-free-bridge managed block — do not edit between the markers; the adapter rewrites it
    - name: "free-bridge"
      disabled: false
      base-url: "http://127.0.0.1:8788/v1"
      keys:
        - api-key: "public"
      models:
        - name: "glm-5"
          alias: "glm-5"
          display-name: "GLM 5"
          max-context-length: 200000
          input-modalities: [text, image]
    # <<< pi-free-bridge managed block
```

Garantías, todas fijadas por test:

- Todo lo de afuera se copia byte a byte: comentarios, orden, otros proveedores,
  `routing`. Tu archivo no se reformatea.
- Reaplicar el mismo catálogo **no escribe nada** (`unchanged`), así un archivo
  que estás mirando no cambia solo.
- Se escribe con staging + `rename`: nadie lee medio config.
- Un catálogo que no se pudo leer, o vacío, **no toca el archivo**. Un 429 del
  relay no es un catálogo vacío.
- Si el archivo no existe, se crea un esqueleto mínimo (versión, puerto, lista
  vacía), porque CPAMC se niega a arrancar sin configuración.

`name` es el modelo que sirve el relay y `alias` es el id que pide el cliente:
son el mismo, para que nadie vea un modelo renombrado sin saberlo.

## Uso nativo

Medido: el binario de CPAMC (`v8.0.76`, extraído de la imagen) corrido como
proceso del host carga el bloque y responde a través del relay. Para probarlo
sin tocar una instalación en uso, apuntá `HOME` y `-config` a un directorio
propio:

```bash
mkdir -p /tmp/cpamc-prueba/home
HOME=/tmp/cpamc-prueba/home ./CLIProxyAPI -config /tmp/cpamc-prueba/config.yaml -no-browser
```

Con la configuración aislada que arma `ensureConfigFile` + `applyProviderBlock`
alcanza: sin auths del host, sin claves del host, y sin escribir nada en su
`HOME`.

```js
import { providerBlock } from "pi-free-bridge/packages/cpamc/src/models.mjs";
import { applyProviderBlock, ensureConfigFile } from "pi-free-bridge/packages/cpamc/src/config.mjs";
import { fetchRelayCatalog } from "pi-free-bridge/core/relay.mjs";

ensureConfigFile("/ruta/a/cpamc/config.yaml", { port: 8317 });
applyProviderBlock("/ruta/a/cpamc/config.yaml", providerBlock(await fetchRelayCatalog()));
```

Después, que CPAMC relea el archivo (su watcher lo hace solo en la mayoría de
las versiones; si no, reinicialo).

**Antes de escribir en un CPAMC que ya usás, mirá el bloque sin aplicarlo**: el
`providerBlock()` es texto, así que se puede imprimir y decidir con la evidencia
en la mano.

## Importante: dónde corre CPAMC

`127.0.0.1` significa cosas distintas según dónde viva el proceso, y esto decide
si el puente funciona:

- **CPAMC como proceso del host**: `base-url: http://127.0.0.1:8788/v1` alcanza
  al relay. Es el caso «nativo».
- **CPAMC en un contenedor**: ese `127.0.0.1` es el loopback del contenedor, no
  el del host. Los modelos se registran y se ven en `/v1/models`, pero cada
  llamada falla con `connect: connection refused`. Un contenedor es **otro
  entorno** y necesita su propio relay adentro: para eso está la imagen de acá
  abajo.

Apuntar el contenedor al relay del host no es una opción: el relay escucha sólo
en loopback a propósito, y hacerlo escuchar más obligaría a reiniciarlo.

## Uso en Docker

La imagen es autocontenida: relay, WARP y CPAMC adentro, con el estado en un
volumen. No comparte nada con la instalación del host — ni puertos, ni configuración,
ni ledger de IPs.

```bash
docker build -f packages/cpamc/Dockerfile -t pi-free-bridge-cpamc .
docker run -d --name cpamc-free -p 18317:8317 -v cpamc-data:/data pi-free-bridge-cpamc
```

Al arrancar hace, en orden: usa `/data/free-bridge` como estado, levanta el relay,
levanta WARP, crea la configuración si falta, escribe el bloque del provider, y
arranca CPAMC en primer plano (el contenedor vive lo que vive CPAMC).

### Sin privilegios, y por qué

**No hace falta `--cap-add NET_ADMIN` ni `--device /dev/net/tun`.** `warp-minimal`
es un cliente masque de espacio de usuario: escucha en loopback y sirve `/health`,
así que dentro de un contenedor corre con un contenedor normal.

Lo que sí hace falta es un **almacén de confianza**. `node:24-slim` no trae
`/etc/ssl/certs/ca-certificates.crt`, y sin él Go rechaza el certificado de
Cloudflare con `x509: certificate signed by unknown authority` y el pool nunca se
llena. La imagen copia el bundle de la imagen de CPAMC y apunta `SSL_CERT_FILE`.

### El relay no se publica

`-p 18788:8788` no funciona: el relay escucha en `127.0.0.1` adentro del
contenedor, que no es la interfaz a la que llega el mapeo de puertos. Y escuchar
en `0.0.0.0` sería lo contrario de lo que el diseño pide. El único puerto que se
publica es el de CPAMC.

### El panel sí, con su propia puerta

El panel es el hub visual del puente (S17, L43): estado medido, modo de WARP y
reciclaje. Lo sirve el propio relay, pero `8788` no se publica, así que para verlo
desde el navegador se abre **una puerta que sólo responde el panel**:

```bash
docker run -d --name cpamc-free \
  -p 127.0.0.1:18317:8317 -p 127.0.0.1:18790:8790 \
  -e RELAY_PANEL_PORT=8790 -e RELAY_PANEL_HOST=0.0.0.0 \
  -v cpamc-data:/data pi-free-bridge-cpamc
```

Los dos números son distintos a propósito, y por el mismo motivo que CPAMC usa
`18317` en vez de `8317`: el puerto del host no puede pisar el de la instalación
nativa, que ya tiene su relay y su panel. Adentro del contenedor los puertos son
los del diseño (`8317` y `8790`); afuera se publican corridos, sobre `127.0.0.1`.

`RELAY_PANEL_PORT` levanta un segundo listener que contesta `/panel`,
`/panel/state`, `/panel/mode` y `/panel/recycle`, y nada más: `/health`,
`/v1/models` y el chat siguen detrás. `RELAY_PANEL_HOST` decide la interfaz —por
defecto `127.0.0.1`; acá hace falta `0.0.0.0` porque el mapeo de puertos llega a
la interfaz del contenedor, no a su loopback—. Del lado del host conviene
publicarlo sobre `127.0.0.1`, como en el ejemplo: así lo ve esta máquina y nadie
más en la red.

Sin `RELAY_PANEL_PORT` el relay es exactamente el de siempre, y el panel sigue
respondiendo donde ya respondía.

### Build sin depender del rate limit de GitHub

La etapa de WARP usa el instalador del core (asset correcto + sha256 verificado
contra `checksums.txt`). La API anónima de GitHub permite 60 requests por hora
por IP, así que si el build muere por cuota, se le puede nombrar la versión:

```bash
docker build -f packages/cpamc/Dockerfile \
  --build-arg WARP_MINIMAL_URL=https://github.com/Deury08/warp-minimal/releases/download/v0.4.0/warp-minimal_v0.4.0_linux_amd64.tar.gz \
  -t pi-free-bridge-cpamc .
```

Ese camino verifica igual contra `checksums.txt`: no es confiar en la descarga.

## Manejo del relay

| Acción | Respuestas posibles |
| --- | --- |
| estado (`GET /health`) | `healthy` con el payload, o `absent` |
| reciclar WARP (`POST /warp/recycle`) | `recycled`, `refused` (con el motivo), `unreachable` |

`describe()` devuelve las tres cosas juntas: la URL a la que apunta CPAMC, si algo
contesta ahí, y qué dice. La URL se informa **aunque no conteste**, porque «no hay
relay en esta dirección» es el dato accionable.

La implementación sale de `core/control.mjs`, compartida con el adaptador de
opencode.

## Reparto de salidas WARP

CPAMC todavía no tiene menú —«un contenedor no tiene menú»—, así que el modo de
reparto **no se elige acá**. El trabajo es que el día que el menú llegue no haya
que volver a tocar nada, ni inventar una segunda verdad. El valor queda expuesto
donde ese menú lo va a leer:

| Pieza | Dónde |
| --- | --- |
| El valor | `warpExitMode` en la configuración del puente: `default` \| `fifo` \| `parallel` |
| Leerlo | `menuChoice("set-warp-exit-mode")` en `core/menu.mjs` → el valor actual, ya marcado en la lista |
| Escribirlo | `runMenuAction("set-warp-exit-mode", { value })` → el mismo `writeBridgeConfig` de `core/relay.mjs` |

Ni CPAMC ni el menú futuro leen el archivo por su cuenta: `core/menu.mjs` es la
costura, igual que `core/control.mjs` para el estado y el reciclado. Un archivo
que todavía no guardó nada se lee como `default` — el comportamiento de hoy — y
`menuChoice` informa además que nunca se eligió, para que «elegí default» y «no
elegí nada» no se confundan. La elección aplica en la próxima petición: el relay
relee la configuración.

No hay una lista de modos en este paquete, y es a propósito: dos copias son dos
verdades, y la que el relay leyó primero gana.
`packages/cpamc/test/exit-mode-seam.test.mjs` fija las dos cosas — que la costura
existe y que este paquete no tiene copia propia.

## Tests

```bash
node --test packages/cpamc/test/
```

Treinta y ocho casos: el bloque del provider, la colocación sin tocar el resto del
archivo, el no-op cuando nada cambió, la baja de un modelo, el esqueleto, la
lista de flujo vacía, el bloque del relé, la costura del reparto de salidas
(leída del modelo compartido, sin copia local) y los invariantes de la imagen
(sin capabilities, con bundle de confianza, core empaquetado, CPAMC en primer
plano).
