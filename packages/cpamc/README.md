# pi-free-bridge para CPAMC

Registra los modelos libres del relay en CPAMC y maneja el relay por HTTP. El
mismo código funciona **nativo** (como biblioteca en un CPAMC del host que
comparte el relay de Pi/opencode) y **en Docker** (con su propio relay, su propio
WARP y su propia configuración adentro de la imagen).

CPAMC registra proveedores por configuración, no por plugin: no hay API de
plugins de modelo. Por eso el adaptador escribe en `config.yaml`.

> **Estado de publicación:** `cpamc-free-bridge` todavía **no está publicado en
> npm**. El `package.json` del paquete está listo (`private: false`, `prepack`
> vendoriza `core/` y `relay.mjs`), pero hoy se usa **desde el clon del repo o
> construyendo la imagen Docker**; no hagas `npm install cpamc-free-bridge`. La
> publicación en npm queda a pedido/decisión del dueño.

## Por qué no usa la Management API

Existe (`/v0/management/*`), pero no es usable: CPAMC hashea en el arranque el
`secret-key` que encuentre en claro, así que el valor guardado ya no autentica y
todo devuelve 401. Adivinar rutas y cuerpos contra un servicio que el dueño tiene
corriendo no es una opción, así que se usa el archivo.

## Cómo se instala y se ejecuta

### Desde el clon del repo (uso nativo)

No hay instalación por npm. Cloná el repo y trabajá desde la raíz; Node `>=20`
es el único requisito del adaptador. El paquete se importa con rutas relativas
al checkout:

```js
import { prepareRelay } from "./packages/cpamc/src/start.mjs";
import { ensureConfigFile, applyProviderBlock, registeredModels } from "./packages/cpamc/src/config.mjs";
import { providerBlock } from "./packages/cpamc/src/models.mjs";
import { describe, relayStatus, recycleWarp } from "./packages/cpamc/src/status.mjs";
import { fetchRelayCatalog } from "./core/relay.mjs";

await prepareRelay();
```

`prepareRelay()` es el arranque del adaptador nativo: si hay Bun, materializa el
closure versionado de `relay.mjs` en el estado compartido (`relays/relay-<v>/`);
si no hay Bun y ya existe un binario del relay, lo reusa sin descargar nada; si
no hay ninguno, instala el binario compilado de la release. Nunca mata un relay
que esté respondiendo.

El adaptador es una biblioteca: **no levanta un proceso relay por su cuenta**.
En una máquina con Pi u opencode, el relay compartido (`127.0.0.1:8788`) ya está
arrancado y se reutiliza. Si arrancás el relay a mano para una prueba, usá un
`node relay.mjs` o el binario con el mismo estado compartido; el catálogo y el
manejo HTTP asumen que el relay responde en `http://127.0.0.1:8788`.

Si más adelante el paquete se publica, los subpaths exportados son `.`
(`src/status.mjs`), `./models`, `./config`, `./status` y `./start`; `core/` y
`relay.mjs` vendorizados quedan internos del paquete.

### Configuración de CPAMC: qué escribe el adaptador

El adaptador es dueño de **un solo bloque** dentro de `config.yaml`, delimitado
por dos comentarios:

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

- Todo lo de afuera de los marcadores se copia **byte a byte**: comentarios,
  orden, otros proveedores, `routing`. Tu archivo no se reformatea.
- Reaplicar el mismo catálogo **no escribe nada** (`unchanged`), así un archivo
  que estás mirando no cambia solo.
- Se escribe con staging (`<archivo>.<pid>.tmp`) + `rename`: nadie lee medio
  config, y el temporal se limpia aunque falle.
- Un catálogo que no se pudo leer, o vacío, **no toca el archivo**: `providerBlock`
  devuelve `undefined`, `applyProviderBlock` responde `skipped`, y el bloque
  anterior queda intacto. Un 429 del relay no es un catálogo vacío.
- Si el archivo no existe, `ensureConfigFile` crea un esqueleto mínimo
  (`config-version: 8`, `server.port`, `api-keys.openai-compatibility: []`),
  porque CPAMC se niega a arrancar sin configuración. Si el archivo ya existe,
  responde `present` y no lo modifica.
- Si `api-keys:` o `openai-compatibility:` faltan, se crean en la sección
  correcta; si `openai-compatibility: []` está como lista de flujo vacía, se
  convierte en lista de bloque para poder colocar el ítem.
- Un marcador de inicio sin marcador de fin se trata como un bloque a medias:
  se reemplaza el resto del bloque y se cierra con el marcador final.
- **No hay backup automático** (`.bak` u otro): la protección es el staging +
  `rename`, el no-op sin cambios y no tocar bytes fuera del bloque. Si querés
  una copia antes de la primera escritura, copiá el `config.yaml` a mano.

`name` es el modelo que sirve el relay y `alias` es el id que pide el cliente:
son el mismo, para que nadie vea un modelo renombrado sin saberlo. El proveedor
se llama `free-bridge` y no lleva `prefix`.

### Transformación del catálogo

`providerBlock(catalog, endpoint?)` es puro: convierte el catálogo del relay en
la entrada del provider o devuelve `undefined`.

- `base-url` sale de `core/control.mjs`: `http://127.0.0.1:8788/v1` por defecto
  (loopback; el host decide el puerto con `PI_FREE_BRIDGE_RELAY_PORT`).
- `keys` usa la API key literal `public` del core (`API_KEY`); no hay
  credenciales reales guardadas.
- `display-name` usa `entry.name` si viene; si no, el id.
- `max-context-length` se toma de `limit.context` (o del legado anidado
  `meta.limit.context`) cuando es un número positivo finito.
- `input-modalities` traduce los MIME del relay a tokens de CPAMC: `image/*`,
  `audio/*`, `video/*`, `application/pdf` y `text`; deduplica y descarta lo que
  CPAMC no puede expresar. Si el catálogo no declara nada usable, el campo se
  omite para heredar el default de CPAMC (no se convierte un modelo text-only en
  visión ni al revés).

### Integración paso a paso (nativo)

El orden importa: el relay tiene que estar respondiendo para leer el catálogo.

1. **Preparar el runtime** con `await prepareRelay()` (ver arriba) y comprobar
   que el relay compartido responde `GET http://127.0.0.1:8788/health`.
2. **Leer el catálogo** con `const catalog = await fetchRelayCatalog()` (de
   `core/relay.mjs`). Si el relay no contesta o devuelve error, el objeto trae
   `unavailable` y `providerBlock` devuelve `undefined`.
3. **Construir el provider** con `const provider = providerBlock(catalog)`.
4. **Asegurar el archivo** con
   `ensureConfigFile("/ruta/a/cpamc/config.yaml", { port: 8317 })`. El camino
   (`config.yaml`) es el que CPAMC va a leer; no hay default de biblioteca.
5. **Aplicar el bloque** con
   `applyProviderBlock("/ruta/a/cpamc/config.yaml", provider)`.
6. **Arrancar CPAMC** pasándole ese mismo archivo, por ejemplo:

   ```bash
   ./CLIProxyAPI --config /ruta/a/cpamc/config.yaml
   ```

   (el entrypoint Docker usa `--config`; si tu build usa `-config`, es el mismo
   parámetro con un solo guion).

Ejemplo completo aislado, para probar sin tocar una instalación en uso:

```js
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureConfigFile, applyProviderBlock, registeredModels } from "./packages/cpamc/src/config.mjs";
import { providerBlock } from "./packages/cpamc/src/models.mjs";
import { fetchRelayCatalog } from "./core/relay.mjs";

const dir = mkdtempSync(join(tmpdir(), "cpamc-prueba-"));
const configPath = join(dir, "config.yaml");
const catalog = await fetchRelayCatalog();
console.log("catálogo:", catalog.models?.length ?? 0, "modelos gratis");
ensureConfigFile(configPath, { port: 8317 });
const result = applyProviderBlock(configPath, providerBlock(catalog));
console.log("bloque:", result.status, "en", result.path);
console.log("modelos registrados:", registeredModels(configPath));
```

Después, arrancá el CPAMC de prueba con ese `config.yaml` (`--config`) y un
`HOME` temporal si querés aislar también su estado:

```bash
HOME=/tmp/cpamc-prueba/home ./CLIProxyAPI --config /tmp/cpamc-prueba/config.yaml -no-browser
```

`registeredModels(path)` lee sólo los `name` del bloque administrado, sin parsear
el resto del YAML. `describe()` de `src/status.mjs` devuelve la URL del relay,
si contesta y el health; `relayStatus` y `recycleWarp` son las operaciones HTTP
compartidas con el adaptador de opencode.

### Verificación de la integración

Con CPAMC corriendo sobre el mismo `config.yaml`:

```bash
curl http://127.0.0.1:8317/v1/models
```

La verificación esperada con el catálogo vigente es que CPAMC muestre **10
modelos** (los mismos ids gratis que sirve el relay) y que cada uno aparezca con
`owned_by: "free-bridge"`. `owned_by` lo asigna CPAMC a partir del `name` del
proveedor; el adaptador no escribe ese campo en el YAML. Si CPAMC usa otro
puerto, cambiá `8317` por el que tenga configurado en `server.port`.

Para ver el catálogo crudo del relay (sin pasar por CPAMC):

```bash
curl http://127.0.0.1:8788/v1/models
curl http://127.0.0.1:8788/health
```

Cuando el servicio publica o retira modelos, volvé a correr la lectura del
catálogo y `applyProviderBlock`; el bloque se reemplaza y la baja de un modelo
también se propaga. CPAMC relee el archivo por su watcher en la mayoría de las
versiones; si tu build no lo hace, reinicialo.

**Antes de escribir en un CPAMC que ya usás, mirá el bloque sin aplicarlo**:
`providerBlock()` es texto, así que se puede imprimir y decidir con la evidencia
en la mano.

## Importante: dónde corre CPAMC

`127.0.0.1` significa cosas distintas según dónde viva el proceso, y esto decide
si el puente funciona:

- **CPAMC como proceso del host**: `base-url: http://127.0.0.1:8788/v1` alcanza
  al relay compartido. Es el caso «nativo».
- **CPAMC en un contenedor**: ese `127.0.0.1` es el loopback del contenedor, no
  el del host. Los modelos se registran y se ven en `/v1/models`, pero cada
  llamada falla con `connect: connection refused`. Un contenedor es **otro
  entorno** y necesita su propio relay adentro: para eso está la imagen de esta
  sección.

Apuntar el contenedor al relay del host no es una opción: el relay escucha sólo
en loopback a propósito, y hacerlo escuchar más obligaría a reiniciarlo.

## Uso en Docker

La imagen es autocontenida: relay, WARP y CPAMC adentro, con todo el estado en
un volumen `/data`. No comparte nada con la instalación del host — ni puertos,
ni configuración, ni ledger de IPs. Se construye desde el clon del repo; no
necesita `npm install cpamc-free-bridge`.

```bash
docker build -f packages/cpamc/Dockerfile -t pi-free-bridge-cpamc .
docker run -d --name cpamc-free \
  -p 127.0.0.1:18317:8317 \
  -v cpamc-data:/data \
  pi-free-bridge-cpamc
# CPAMC: http://127.0.0.1:18317
```

### Qué lleva la imagen

El `Dockerfile` tiene tres etapas:

1. **Builder de WARP** (`node:24-slim`): copia `package.json`, `core/`,
   `relay.mjs` y `packages/` del repo, y ejecuta
   `node packages/cpamc/scripts/fetch-warp.mjs /opt/free-bridge` con un `HOME`
   temporal para que el instalador no ensucie la imagen. El script usa el
   instalador del core (`findWarpAsset`/`installWarpBinary`): elige el asset de
   la plataforma y verifica su sha256 contra el `checksums.txt` de la release.
2. **CPAMC** (`eceasy/cli-proxy-api:latest`): aporta el binario
   `/CLIProxyAPI/CLIProxyAPI` y el bundle de CAs
   `/etc/ssl/certs/ca-certificates.crt`; no pinea una versión propia de CPAMC.
3. **Imagen final** (`node:24-slim`): copia el binario de CPAMC, el bundle de
   CAs y `/opt/free-bridge/warp-minimal`, y los archivos del repo en `/app`.
   Declara `VOLUME ["/data"]`, `EXPOSE 8317` y el entrypoint
   `node /app/packages/cpamc/docker-entrypoint.mjs`.

Variables que fija la imagen (y que se pueden pisar al correrla):

| Variable | Default | Uso |
| --- | --- | --- |
| `NODE_ENV` | `production` | Entorno de Node |
| `SSL_CERT_FILE` | `/etc/ssl/certs/ca-certificates.crt` | Bundle que Go necesita para el certificado de Cloudflare; sin él el pool WARP nunca se llena |
| `FREE_BRIDGE_RELAY_PORT` | `8788` | Puerto del relay adentro (loopback) |
| `FREE_BRIDGE_WARP_PORT` | `8789` | Puerto del proxy WARP adentro (loopback, nunca se publica) |
| `FREE_BRIDGE_STATE_DIR` | `/data/free-bridge` | Directorio de estado del puente en el volumen |
| `CPAMC_CONFIG` | `/data/config.yaml` | `config.yaml` que lee y escribe el entrypoint |

### Cómo arranca el contenedor

El entrypoint (`docker-entrypoint.mjs`) usa `containerPlan(process.env)` de
`src/container.mjs` y ejecuta, en este orden:

1. Imprime el plan, crea `/data/free-bridge/warp` y busca `warp-minimal`:
   primero en `/data/free-bridge/warp/warp-minimal` (así se puede actualizar el
   binario dentro del volumen sin reconstruir la imagen), después en
   `/opt/free-bridge/warp-minimal` (el que trae la imagen).
2. **Levanta WARP** en `127.0.0.1:8789` y espera hasta 20 s a que su `/health`
   publique `active > 0`. Si no aparece a tiempo, avisa por stderr y sigue: el
   relay puede arrancar igual sin WARP.
3. **Levanta el relay** desde el `relay.mjs` empaquetado en `/app`, escuchando en
   `127.0.0.1:8788`, con `RELAY_STDIN_LIFETIME=off`, `RELAY_WARP_MODE=auto` por
   defecto (`PI_FREE_BRIDGE_WARP_MODE` lo cambia; `off`/`auto`/`on`),
   `RELAY_CONFIG_PATH=/data/free-bridge/config.json`,
   `PI_FREE_BRIDGE_WARP_BIN` apuntando al binario de WARP y
   `RELAY_QUOTA_PATH=/data/free-bridge/quota-ledger.json`. Espera hasta 15 s a
   que `GET /health` conteste.
4. **Escribe la configuración de CPAMC**: `ensureConfigFile("/data/config.yaml",
   { port: 8317 })` crea el esqueleto si falta (nunca pisa uno existente), y si
   el relay contestó lee el catálogo y aplica el bloque del provider con
   `applyProviderBlock`.
5. **Arranca CPAMC** en primer plano con
   `/CLIProxyAPI/CLIProxyAPI --config /data/config.yaml` (`PWD=/data`). El
   contenedor vive mientras viva CPAMC: al recibir `SIGTERM`/`SIGINT` se lo
   pasa a CPAMC, y cuando CPAMC termina manda `SIGTERM` al relay y sale.

El entrypoint **no reinicia** el relay si éste muere durante la vida del
contenedor; CPAMC sigue corriendo y las llamadas al provider fallarán hasta
reiniciar el contenedor. WARP tampoco se reinicia solo. Para recuperar el
servicio, reiniciá el contenedor.

### Sin privilegios, y por qué

**No hace falta `--cap-add NET_ADMIN` ni `--device /dev/net/tun`.** `warp-minimal`
es un cliente masque de espacio de usuario: escucha en loopback y sirve `/health`,
así que dentro de un contenedor corre con un contenedor normal.

Lo que sí hace falta es un **almacén de confianza**. `node:24-slim` no trae
`/etc/ssl/certs/ca-certificates.crt`, y sin él Go rechaza el certificado de
Cloudflare con `x509: certificate signed by unknown authority` y el pool nunca se
llena. La imagen copia el bundle de la imagen de CPAMC y apunta `SSL_CERT_FILE`
(el entrypoint también lo pasa al proceso WARP).

### El relay no se publica

`-p 18788:8788` no funciona: el relay escucha en `127.0.0.1` adentro del
contenedor, que no es la interfaz a la que llega el mapeo de puertos. Y escuchar
en `0.0.0.0` sería lo contrario de lo que el diseño pide. El único puerto de
servicio que se publica es el de CPAMC (`8317` adentro; en el host conviene
mapearlo a `18317` sobre `127.0.0.1`, como en el ejemplo, para no pisar el del
host). El puerto del panel se publica aparte y solo si lo pedís (siguiente
sección).

### El panel dentro del contenedor

El panel lo sirve el propio relay, pero `8788` no se publica, así que hay una
puerta que sólo responde el panel. Se habilita con `RELAY_PANEL_PORT` y
`RELAY_PANEL_HOST`; por defecto el host es `127.0.0.1`, así que en Docker hay
que usar `0.0.0.0` para que el mapeo de puertos la alcance:

```bash
docker run -d --name cpamc-free \
  -p 127.0.0.1:18317:8317 \
  -p 127.0.0.1:18790:8790 \
  -e RELAY_PANEL_PORT=8790 \
  -e RELAY_PANEL_HOST=0.0.0.0 \
  -v cpamc-data:/data \
  pi-free-bridge-cpamc
# panel: http://127.0.0.1:18790/panel
```

Adentro los puertos son los del diseño (`8317` y `8790`); afuera se publican
corridos sobre `127.0.0.1` para no pisar la instalación nativa. `RELAY_PANEL_PORT`
levanta un segundo listener que contesta `/panel`, `/panel/state`,
`/panel/mode`, `/panel/exit-mode`, `/panel/max-exits`, `/panel/pool-size` y
`/panel/recycle`, y nada más: `/health`, `/v1/models` y el chat siguen detrás y
responden 404 por esa puerta. Sin `RELAY_PANEL_PORT` el relay es exactamente el
de siempre, y el panel sigue respondiendo en el mismo origen del relay.

El panel en el contenedor lee el estado medido del relay y permite cambiar el
modo de WARP y el reparto de salidas (se guardan en `/data/free-bridge/config.json`),
el tope de salidas del relay (`warpMaxExits`, 1..64), el tamaño del pool del
proxy (`pool_size` en `/data/free-bridge/warp/config.json`, 1..64, se aplica
cuando WARP reinicie) y reciclar WARP. No instala ni actualiza binarios.

### Actualizar la imagen y el estado

- **Código del relay/adaptador/CPAMC**: reconstruí la imagen y recreá el
  contenedor. El volumen `/data` conserva `config.yaml`, `config.json`, el
  ledger de cuotas y, si lo pusiste ahí, tu `warp-minimal` propio.
- **WARP**: la imagen trae `/opt/free-bridge/warp-minimal`, pero el entrypoint
  prefiere `/data/free-bridge/warp/warp-minimal` si existe. Para actualizar solo
  WARP sin reconstruir, reemplazá ese archivo en el volumen (por ejemplo con una
  copia del binario verificado) y reiniciá el contenedor. Si no existe en el
  volumen, se usa el de la imagen.
- **Relay**: dentro del contenedor no corre el auto-materializado de slot de Pi
  ni de opencode; el entrypoint ejecuta el `relay.mjs` de `/app`. Actualizarlo
  es reconstruir la imagen.
- **Config de CPAMC**: `ensureConfigFile` sólo crea si falta; al reiniciar, el
  entrypoint vuelve a aplicar el bloque del provider con el catálogo que
  responda el relay en ese arranque, sin tocar el resto de `config.yaml`.

### Build sin depender del rate limit de GitHub

La etapa de WARP usa el instalador del core (asset correcto + sha256 verificado
contra `checksums.txt`). La API anónima de GitHub permite 60 requests por hora
por IP, así que si el build muere por cuota, se le puede nombrar la release
pinned por URL. Ese camino descarga el archivo indicado y verifica igual su
sha256 contra el `checksums.txt` de esa release:

```bash
docker build -f packages/cpamc/Dockerfile \
  --build-arg WARP_MINIMAL_URL=https://github.com/Deury08/warp-minimal/releases/download/<tag>/<asset-linux-amd64>.tar.gz \
  -t pi-free-bridge-cpamc .
```

El asset debe corresponder a la plataforma Linux de la imagen y el tag debe
existir en la release de `warp-minimal`; no es confiar en la descarga, porque el
checksum se verifica igual.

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

CPAMC todavía no tiene menú propio en el Management Center —el plugin Go quedó
diferido—, así que el reparto **no se elige desde una pantalla de CPAMC**; sí se
puede ver y cambiar desde el panel del relay (`/panel`). El modelo de acciones
compartido ya expone el valor para el día que el menú de CPAMC exista:

| Pieza | Dónde |
| --- | --- |
| El valor | `warpExitMode` en la configuración del puente (`~/.free-bridge/config.json`): `default` \| `fifo` \| `parallel` |
| Leerlo | `menuChoice("set-warp-exit-mode")` en `core/menu.mjs` → el valor actual, ya marcado en la lista |
| Escribirlo | `runMenuAction("set-warp-exit-mode", { value })` → el mismo `writeBridgeConfig` de `core/relay.mjs` (config canónica del estado) o `POST /panel/exit-mode` del relay |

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
node --test packages/cpamc/test/*.mjs
```

**42 casos** en cinco archivos: el bloque del provider, la colocación sin tocar
el resto del archivo, el no-op cuando nada cambió, la baja de un modelo, el
esqueleto, la lista de flujo vacía, el bloque del relé, la costura del reparto de
salidas (leída del modelo compartido, sin copia local), el vendoring/`pack`
autocontenido y los invariantes de la imagen (sin capabilities ni devices, con
bundle de confianza, core empaquetado, WARP en loopback, CPAMC en primer plano y
el ledger en el volumen). No corras esta suite con `bun test`.
