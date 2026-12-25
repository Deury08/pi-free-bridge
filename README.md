# pi-free-bridge

**Los modelos gratis de OpenCode, dentro de Pi, opencode y CPAMC, sin pagar y
sin crear una cuenta.**

El puente es un core compartido (`core/*.mjs` y `relay.mjs`) con adaptadores por
host: la extensión de Pi (`index.ts`, paquete `pi-free-bridge`), el plugin de
opencode (`packages/opencode`, `opencode-free-bridge`) y el adaptador de CPAMC
(`packages/cpamc`, `cpamc-free-bridge`). El relay habla con el servicio de
OpenCode y los adaptadores registran los modelos en cada host y abren su menú o
consola sobre el mismo relay.

Hay **un solo relay por máquina**, en loopback `127.0.0.1:8788` (el proxy WARP
por defecto en `127.0.0.1:8789`); nunca escucha en `0.0.0.0`. Si un host ya lo
levantó, el otro lo reusa y nunca arranca un segundo.

No necesitás tener OpenCode instalado, ni abierto, ni haberlo usado nunca.
Tampoco necesitás una API key: el tier gratuito no pide una.

Publicación en npm:

- `pi-free-bridge@0.8.8` y `opencode-free-bridge@0.8.8` están publicados.
- `cpamc-free-bridge` (versión 0.8.8 lista) **todavía no está publicado en npm**;
  por ahora se usa desde el clone del repo o con la imagen Docker. Ver
  [`packages/cpamc/README.md`](packages/cpamc/README.md).

## Qué instala

Una pieza obligatoria por host y el relay:

1. **La extensión o adaptador del host**. Pi es este paquete (`pi-free-bridge`);
   opencode usa `opencode-free-bridge`; CPAMC usa `cpamc-free-bridge` (no
   publicado todavía). Cada uno registra los modelos en su host y comparte el
   mismo core.
2. **El relay**. El código viaja en cada extensión como `relay.mjs` (~107 KB con
   `core/*.mjs`). Si hay Bun, al arrancar la extensión materializa una copia
   versionada en `<stateDir>/relays/relay-<versión>/` y la usa sin bajar nada.
   Opcionalmente existe un **binario compilado** para tu sistema operativo
   (Windows x64, Linux x64/ARM, macOS Intel/Apple Silicon), de ~110 MB porque
   lleva el runtime de Bun adentro.

El relay necesita un runtime, y hay dos caminos para tenerlo:

| Si tenés… | Qué usa el relay | ¿Bajás algo? |
| --- | --- | --- |
| **Bun** instalado | `bun <stateDir>/relays/relay-<versión>/relay.mjs` (o el `relay.mjs` empaquetado si falta la closure) | **No. Nada.** |
| Ni Bun ni binario | El binario compilado de la release | Sí, ~110 MB, desde el menú |

**Si ya tenés Bun, no instales el relay.** El código ya lo tenés y las
actualizaciones viajan con npm: al arrancar, la extensión materializa la versión
nueva en el slot versionado sin tocar el relay que esté respondiendo. Ver
[Actualización del relay](#actualización-del-relay).

Un binario compilado, en cambio, npm nunca lo toca: se actualiza desde el menú.
Con Bun presente, **Bun le gana al arrancar** y el binario queda como respaldo
inerte para el día que desinstales Bun.

Tres cosas que conviene saber de entrada:

- **Nada se descarga al abrir Pi.** El relay script sale del paquete; el binario
  compilado sólo se baja si lo pedís desde el menú.
- **Bun no hace falta**, pero si ya lo tenés gana siempre: el relay corre como
  script, no como binario. Si lo sacás, el binario que quede en `<stateDir>/bin/`
  arranca solo.
- **Node sí hace falta** para Pi (es una app de Node). opencode y CPAMC tienen su
  propio runtime.

## Cómo se instala

Dos caminos para el mismo paquete. El especificador `npm:` es obligatorio.

```bash
# comando para gentle-shell
gentle-shell install npm:pi-free-bridge
```

```bash
# comando para pi
pi install npm:pi-free-bridge
```

Reiniciá Pi una vez y escribí `/free-bridge` para abrir el menú.

Para opencode, el adaptador `opencode-free-bridge@0.8.8` se instala como plugin
con su directorio `package.json` + `index.js`; los pasos están en
[`packages/opencode/README.md`](packages/opencode/README.md). En opencode el
comando es `/free-bridge` (alias `/relay`). Para CPAMC, que **no está en npm**,
se usa desde el clone o Docker: ver [`packages/cpamc/README.md`](packages/cpamc/README.md).

## Instalar, paso a paso

Seis pasos: dos de terminal, el resto desde la sesión de Pi. Las capturas son de
una instalación real en Windows; en Linux y macOS cambian los diálogos del
sistema, no los pasos.

Los pasos 5 y 6 son solo para WARP. Si no lo querés, los podés saltear: el puente
funciona igual contra tu conexión directa.

### 1. Instalar la extensión

El comando es el de [Cómo se instala](#cómo-se-instala), con la forma que te
toque: `gentle-shell` o `pi`. Escribilo en el terminal y dale Enter.

![Escribiendo el comando de instalación](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/01-escribiendo-el-comando-de-instalacion.png)

### 2. Confirmar que quedó instalada

El comando resuelve el paquete desde npm y termina avisando que quedó instalado.
No clona ningún repo: si no ves esa confirmación, no sigas, volvé a correr el
paso 1.

![Salida del comando después de instalar](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/02-comando-ejecutado.png)

### 3. Abrir el menú

Dentro de Pi escribí `/free-bridge`. Con el `/` aparece el autocompletado; Enter
abre el menú.

El menú sigue **dos niveles, por sectores** (primero el sector, después la
acción). El modelo compartido (`core/menu.mjs`) define las mismas acciones para
el `/free-bridge` de Pi y el de opencode (que además acepta `/relay`):

```
Relay    → Instalar / actualizar relay · Estado del puente · Diagnóstico
WARP     → Modo de WARP · Reparto de salidas WARP · Tope de salidas WARP ·
           Pool del proxy WARP · Instalar / actualizar WARP · Reciclar WARP
Red      → Protocolo: v1 / v2
Sesión   → Modelos · Refrescar sesión

Panel web: http://127.0.0.1:8788/panel
```

![El menú por sectores](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/03-menu-por-sectores.png)

Las acciones nuevas de WARP son las mismas que ofrece el panel:

- **Tope de salidas WARP** — cuántas salidas del pool puede usar el relay
  (`warpMaxExits`, entero `1..64`). Aplica en la próxima petición, sin reiniciar.
- **Pool del proxy WARP** — tamaño del pool del proxy (`pool_size`, entero
  `1..64`). Se escribe en la config de `warp-minimal` conservando las demás
  claves; aplica cuando el proxy WARP reinicia (o arranca).

Al final, debajo de las secciones, aparece siempre **Panel web:
http://127.0.0.1:8788/panel** (se ajusta al puerto del relay). Abre el panel en
el navegador de forma best-effort (`xdg-open`, `open` o `cmd start`) y, si no
hay navegador, igual muestra la URL para copiarla.

Qué filas aparecen puede depender del host y de tu máquina, y las ausencias son
información:

- **Sin Bun y sin relay**, la extensión de Pi ofrece «Instalar / actualizar
  relay» como puerta de entrada; en el modelo compartido esa acción deja el
  `relay.mjs` del paquete en el slot compartido.
- **Con Bun**, el relay ya corre con tu Bun; la actualización de versión se
  materializa en el slot al arrancar y no hay nada que bajar.
- **Con un relay corriendo**, «Instalar / actualizar WARP» aparece aunque no haya
  binario de WARP todavía: esa fila es cómo se instala.
- «Reciclar WARP» se suma cuando hay un binario al cual pedirle una salida nueva.

Las filas de instalación de binarios muestran el estado que conoce el instalador
(versión publicada, al día o error de verificación) y preguntan antes de
reemplazar.

### 4. Instalar el relay — **sólo si no tenés Bun**

**Si ya tenés Bun instalado, salteá este paso entero.** No hay nada que bajar: el código del relay viaja en el paquete y, al arrancar,
la extensión materializa la versión nueva en `<stateDir>/relays/relay-<versión>/`.
El puente funciona sin bajar un solo byte. En la extensión de Pi, la opción
«Instalar / actualizar relay» ni aparece cuando Bun ya resuelve:

![El sector Relay con Bun instalado: no hay fila para descargar el relay](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/04-sector-relay-con-bun.png)

Sin Bun, entrá a **Relay → Instalar / actualizar relay**. Antes de bajar nada te muestra la
versión, el tamaño, de dónde lo baja y dónde lo instala. Elegí `Yes`: el
`SHA256SUMS` publicado se verifica solo y, si no coincide, no se reemplaza nada.
El binario fallido no se conserva; si el nuevo no responde `/health`, se
restaura el `.prev` que ya sabíamos que arrancaba y el episodio queda en
`bin/failed.log`. El relay script versionado nunca mata un relay que responde.

![Confirmación de la descarga del binario del relay](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/05-aceptando-la-descarga-del-binario-del-relay.png)

### 5. Activar WARP (opcional)

Con el relay corriendo ya aparecen los demás sectores. Si querés salir por WARP,
abrí **WARP → Modo de WARP**.

![El sector WARP: modo, instalar/actualizar warp, y reciclar](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/06-sector-warp-modo.png)
 Si no tenés WARP corriendo ni el binario instalado, Pi te lo
pregunta antes de bajar nada: versión, tamaño, origen y destino. Elegí **`Yes`** y
el checksum se verifica solo contra el `checksums.txt` del release.

![Confirmación de la descarga de warp-minimal](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/07-confirmando-la-descarga-de-warp.png)

### 6. Elegir el modo de WARP

- **`auto`** — primero tu conexión directa y WARP solo cuando el servicio te
  corta por límite. Es el modo recomendado para empezar.
- **`on`** — siempre WARP.
- **`off`** — siempre directo.

El cambio aplica en el próximo pedido, sin reiniciar nada.

![El modo elegido, y la fila diciendo cuál está activo](https://raw.githubusercontent.com/Deury08/pi-free-bridge/master/Imagenes/08-modo-de-warp-elegido.png)

El menú y el panel muestran el modo efectivo y su origen; el cambio aplica en la
próxima petición, sin reiniciar el relay.

### Alternativa: desde el repo clonado

Si ya tenés el repo en disco, la instalación es la misma que cualquier
extensión local, con la ruta al directorio del paquete:

```bash
pi install ./pi-free-bridge   # en PowerShell: pi install .\pi-free-bridge
pi list
pi -p --model oc-sdk-zen/deepseek-v4.1-flash-free "Reply with exactly: OK"
```

Reemplaza al puente de terceros `pi-opencode-bridge`; **no corran los dos en
paralelo**. Sacalo con `pi remove npm:pi-opencode-bridge`.

## Actualización del relay

Cada extensión trae su `relay.mjs`. Al arrancar, si hay Bun, materializa una
copia versionada en `<stateDir>/relays/relay-<versión>/{relay.mjs, core/*.mjs,
package.json}` con renombrado atómico y actualiza el puntero `relayScript` en
`~/.free-bridge/config.json`. Sólo lo hace si la versión empaquetada es
estrictamente mayor que la materializada; si falta parte de la closure
(`core/*.mjs` o `package.json`) cae al `relay.mjs` empaquetado y no deja el slot
roto.

Nunca mata un relay que está respondiendo: la versión nueva queda lista en el
slot y el próximo arranque la usa. El panel y el menú leen el puntero con
`availableRelayVersion` y, si hay una versión mayor esperando, muestran el aviso
«relay vX disponible, se aplica al reiniciar».

**Un solo relay por máquina** en loopback `127.0.0.1:8788` (el proxy WARP por
defecto en `127.0.0.1:8789`); nunca bindea `0.0.0.0`.

## Elegir y usar un modelo

Sólo está el tier gratuito, y sólo lo que el servicio ofrece **en ese momento**:
la lista no viene adentro del paquete. Los reconocés por el nombre, porque
terminan en **`-free`** — por ejemplo `oc-sdk-zen/deepseek-v4.1-flash-free`.

`/model` abre el selector de Pi y ya están ahí: **apenas terminás de instalar**,
sin reiniciar Pi, sin tener OpenCode y sin esperar a nada. Elegís uno de los que
terminan en `-free` y listo. Podés cambiarlo cuando quieras, incluso en el medio
de una sesión.

En el selector aparecen bajo `oc-sdk-zen`, y el panel de la derecha tiene que
decir `pi-free-bridge · ready`.

Cuando el servicio publica un modelo nuevo, aparece solo; cuando retira uno,
desaparece solo.

Escribí cualquier cosa y mirá el pie: `ctx` sube, el costo queda en **`$0.000`**.
Eso es el tier gratuito funcionando a través del relay.

## Los tres comandos de Pi

Después de instalado, todo se maneja desde tres comandos:

| Comando | Para qué |
| --- | --- |
| `/free-bridge` | El menú compartido: Relay, WARP (modo, reparto, tope de salidas, pool del proxy), Red, Sesión y el link al panel web |
| `/free-bridge-warp-recycle` | Pedir una dirección nueva cuando algo se traba |
| `/free-bridge-doctor` | Diagnóstico y reparación del scope, para pegar en un issue |

Instalar o actualizar `warp-minimal` vive en el menú, en **WARP →
Instalar / actualizar WARP**: descarga la última release publicada y reemplaza
el archivo. **Es la única acción que detiene el proxy**, porque el binario cambia
debajo del proceso que sirve, y pregunta antes de tocarlo. **Nada lo detiene
automáticamente**: ni cerrar una sesión de Pi, ni recargar, ni desactivar WARP.

El comando `/free-bridge` de opencode (alias `/relay`) usa el mismo modelo de
menú y muestra las mismas acciones y el link al panel. Las acciones de
instalación/reciclado piden confirmación; un reciclado puede cortar llamadas en
curso.

## También para opencode y CPAMC

El puente no es sólo de Pi. El relay es uno solo por máquina, y cada host tiene
su adaptador: registra los modelos en la plataforma y maneja el relay por HTTP.
Si Pi ya lo levantó, el otro host lo encuentra y lo reusa — nunca arranca un
segundo.

| Host | Adaptador | Qué hace |
| --- | --- | --- |
| Pi | la extensión misma | menú, relay, WARP, sesiones |
| opencode | [`packages/opencode`](packages/opencode/README.md) | registra los modelos como el provider `pi-free-bridge` |
| CPAMC | [`packages/cpamc`](packages/cpamc/README.md) | escribe el provider en su `config.yaml`, y hay imagen Docker |

Los adaptadores comparten el core en lugar de duplicar relay, menú, estado,
control, migración o auto-actualización. El de opencode registra el provider
`pi-free-bridge` y aporta `/free-bridge` (alias `/relay`) con el menú compartido
y el link al panel; el de CPAMC escribe el bloque del provider en `config.yaml`
y todavía no tiene menú TUI: el plugin Go dentro del Management Center está
diferido (T9 en `odd/tasks/multi-host-bridge.md`). Ningún adaptador arranca un
segundo relay.

## El panel del puente

Abrí **http://127.0.0.1:8788/panel** en el navegador (o el puerto del relay si
lo cambiaste; el link también aparece al final del menú `/free-bridge`). Lo
sirve el propio relay, así que no agrega servicio, puerto ni dependencia: lee
`/health` del relay y se refresca cada 2 segundos sin recargar la página.

La consola muestra el estado medido, nunca valores inventados:

- **Egress** — estado del egress local (`libre`/`parkeado` y ventana), exits
  WARP usables, **Egress actual**, tabla **Salidas** (id, estado, IP, parqueo) y
  tabla **Parqueadas** (egress, motivo, hits, ventana restante y modelos
  parqueados por modelo).
- **Modo** — `off` / `auto` / `on` y **Reparto de salidas WARP** (`default`,
  `fifo`, `parallel`), con botón de aplicar; muestra el valor y origen efectivos.
- **Salidas WARP** — controles para **Tope de salidas WARP** (`warpMaxExits`) y
  **Pool del proxy WARP** (`pool_size`), ambos enteros `1..64`.
- **Actividad** y **Modelos** — eventos recientes del relay y el catálogo de
  modelos libres con su estado; arriba, chips de relay, WARP, modo, egress
  local, modelos y 429 terminales.

Qué cambia cada control y cuándo:

- **Modo de WARP**, **reparto de salidas** y **tope de salidas** se escriben en
  la config del puente y se aplican en la **próxima petición**, sin reiniciar.
- **Pool del proxy WARP** escribe `pool_size` en la config de `warp-minimal`
  conservando las demás claves; aplica cuando el proxy WARP **reinicia o
  arranca**. No reinicia el proxy por vos.
- Un valor inválido o fuera de `1..64` se rechaza (`400`) y no modifica nada. La
  escritura es atómica (archivo temporal + rename) y tolera colisiones.
- Si hay una versión nueva materializada en el slot, aparece el aviso de
  actualización; el relay actual sigue respondiendo hasta que reinicies.
- **Reciclar WARP** pide confirmación y puede cortar llamadas en curso.

El relay principal escucha siempre en `127.0.0.1`; el panel vive en su mismo
origen. Cuando el panel tiene que verse desde otro lado —o desde el navegador,
si el relay vive dentro de un contenedor— se abre una puerta propia con
`RELAY_PANEL_PORT`. Esa puerta contesta el panel y nada más (no publica
`/health`, `/v1` ni el chat):

```bash
RELAY_PANEL_PORT=8790 node relay.mjs
# http://127.0.0.1:8790/panel
```

`RELAY_PANEL_HOST` elige la interfaz de esa puerta y por defecto es
`127.0.0.1`. Dentro de un contenedor el puerto del host va **corrido**, igual
que el de CPAMC, para no pisar el del relay nativo: adentro `8790`, afuera
`18790`. El `0.0.0.0` de este ejemplo aplica **sólo a la puerta del panel dentro
del contenedor**; el relay y su API no se exponen:

```bash
-p 127.0.0.1:18790:8790 -e RELAY_PANEL_PORT=8790 -e RELAY_PANEL_HOST=0.0.0.0
# http://127.0.0.1:18790/panel
```

## Pruebas y CI

```bash
node --test test/*.test.mjs                 # suite raíz (747 casos en el árbol actual)
node --test packages/opencode/test/         # adaptador opencode (44 casos)
node --test packages/cpamc/test/            # adaptador CPAMC (42 casos)
node test/settings.mjs                      # script aparte, no es .test.mjs
```

**Nunca `bun test`**: Bun 1.4.4 ignora `HOME` en `os.homedir()` y comparte el
graph de módulos entre archivos, así que la aislación de tests falla por razones
que no existen con `node --test`. La CI (`.github/workflows/ci.yml`) tiene dos
jobs obligatorios: `unit` y `container-e2e`. `container-e2e` corre en Docker el
e2e de Pi (`test/container/pi-e2e.sh`) y el de opencode
(`test/container/opencode-e2e.sh`: `node:24`, Bun, `@opencode/cli@2.5.1`,
adaptador desde tarball, slot `0.8.0` roto sembrado, 10 modelos, closure,
`/health` y prompt real). `test/container/` levanta Docker: correrlo **siempre
con timeout**.

## Si algo falla

- **El menú no ofrece la acción que esperás.** Sin Bun ni relay, la puerta de
  entrada de Pi es «Instalar / actualizar relay»; con Bun, las actualizaciones
  se materializan en el slot al arrancar y el menú muestra las acciones del
  modelo compartido. Si el relay corre, «Instalar / actualizar WARP» y «Reciclar
  WARP» aparecen cuando hay con qué ejecutarlos.
- **El panel avisa que hay una versión disponible.** El slot ya tiene la versión
  nueva; se usa en el próximo reinicio. No hace falta matar el relay que está
  respondiendo.
- **Falta un modelo en el picker de Pi.** Corré `/free-bridge-doctor`: arregla la
  lista de modelos que ve el picker y te dice por qué. Si ya estaba arreglada,
  reiniciá Pi. En opencode, verificá con `opencode models` y `opencode run`
  según [`packages/opencode/README.md`](packages/opencode/README.md).
- **El paquete desaparece después de `pi update`.** Corré `pi list` y, si no
  está, volvé a instalarlo con el comando de
  [Cómo se instala](#cómo-se-instala).

## El detalle técnico

Todo lo que no hace falta para usar el puente —cómo elige el ejecutable, cómo
resuelve la sesión del servicio, el contrato del gate, los tres modos de WARP
con su rotación y su recuperación, las variables de entorno, `enabledModels`, la
tabla completa de síntoma → arreglo, las pruebas y el tripwire— vive aparte, en
[`docs/tecnico.md`](https://github.com/Deury08/pi-free-bridge/blob/master/docs/tecnico.md). Tiene su propio índice.

## Licencia

MIT — ver [`LICENSE`](https://github.com/Deury08/pi-free-bridge/blob/master/LICENSE).
