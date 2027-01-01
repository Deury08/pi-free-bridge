# pi-free-bridge — notas técnicas

Este archivo es el detalle que **no** hace falta para usar el puente. El
[`README.md`](../README.md) alcanza para instalar, elegir un modelo y trabajar;
esto es para entender por qué el puente es como es, diagnosticar cuando algo se
rompe y medir un cambio.

Casi todo lo de acá salió de medir, no de leer el código del vendor: las fechas
de medición se conservan donde importan. Se escribe en primera persona a
propósito — «medí», «verifiqué» —, porque la diferencia entre lo comprobado y lo
supuesto es la mitad del contenido.

## Índice

1. [Cómo arranca el relay](#cómo-arranca-el-relay)
   - [Qué ejecutable elige la extensión](#qué-ejecutable-elige-la-extensión)
   - [Puerto](#puerto)
   - [Cómo verificar que funciona](#cómo-verificar-que-funciona)
2. [Cosecha de session id (híbrida)](#cosecha-de-session-id-híbrida)
3. [El contrato del gate](#el-contrato-del-gate)
   - [Requests sin tools (compactación, `/compact`, resúmenes de rama)](#requests-sin-tools-compactación-compact-resúmenes-de-rama)
4. [Egress WARP en detalle](#egress-warp-en-detalle)
   - [Para qué sirve WARP](#para-qué-sirve-warp)
   - [Los tres modos y la regla invariante](#los-tres-modos-y-la-regla-invariante)
   - [Modo del cable (v1 / v2)](#modo-del-cable-v1--v2)
   - [Hot reload](#hot-reload)
   - [Qué mide ese `429`](#qué-mide-ese-429)
   - [Reenvío tras rotación](#reenvío-tras-rotación)
   - [Egress fresco, historial de rotaciones y guardia de ruta](#egress-fresco-historial-de-rotaciones-y-guardia-de-ruta)
   - [Escalera de recuperación: swap apuntado antes que recycle](#escalera-de-recuperación-swap-apuntado-antes-que-recycle)
   - [Parking de la IP local](#parking-de-la-ip-local)
   - [Instalación desde Pi (opción 2)](#instalación-desde-pi-opción-2)
   - [Config compartida con `warp-minimal`](#config-compartida-con-warp-minimal)
5. [Qué registra](#qué-registra)
6. [Referencia de comandos y menú](#referencia-de-comandos-y-menú)
   - [Dentro de una sesión de Pi (slash commands)](#dentro-de-una-sesión-de-pi-slash-commands)
   - [El menú de `/free-bridge`](#el-menú-de-free-bridge)
   - [Dos nombres, no uno por versión](#dos-nombres-no-uno-por-versión)
   - [Qué pasó con los comandos que ya no están](#qué-pasó-con-los-comandos-que-ya-no-están)
   - [De dónde salen los modelos](#de-dónde-salen-los-modelos)
   - [Terminal (fuera de Pi)](#terminal-fuera-de-pi)
   - [Qué comando, cuándo](#qué-comando-cuándo)
7. [Entradas de configuración](#entradas-de-configuración)
8. [El picker está acotado por `enabledModels`](#el-picker-está-acotado-por-enabledmodels)
   - [El puente repara el scope solo](#el-puente-repara-el-scope-solo)
9. [Pruebas](#pruebas)
10. [Tripwire tras un cambio del vendor](#tripwire-tras-un-cambio-del-vendor)
11. [Notas](#notas)
12. [Apéndice: el relay suelto, sin la extensión](#apéndice-el-relay-suelto-sin-la-extensión)
    - [1. Descargá el archivo de tu sistema](#1-descargá-el-archivo-de-tu-sistema)
    - [2. Corrélo](#2-corrélo)
    - [3. Comprobá que está vivo](#3-comprobá-que-está-vivo)
    - [Opciones](#opciones)
    - [Lo que este ejecutable NO hace](#lo-que-este-ejecutable-no-hace)
13. [Los dos planos](dos-planos.md)
14. [El ledger por IP](ledger-por-ip.md)
15. [La escalera del 429](escalera-429.md)
16. [Comandos](comandos.md)

## Cómo arranca el relay

El puente es multipropósito: un core compartido (`core/relay.mjs`, `warp`,
`state`, `control`, `menu`, `panel`, `migrate`, `download`, `relay-install`) y el
`relay.mjs` raíz, consumido por la extensión de Pi (`index.ts`) y los adaptadores
de `packages/opencode` y `packages/cpamc`. Todos comparten un solo relay por
máquina en loopback (`127.0.0.1:8788` por defecto; proxy WARP en
`127.0.0.1:8789`); ningún adaptador arranca un segundo ni bindea `0.0.0.0`.

El gate de `/inference/v1` ahora inspecciona el fingerprint TLS del cliente y
solo acepta clientes que se parezcan a Bun. Pi 1.2.0 corre sobre Node, así que
ningún request que salga desde Pi puede pasar el gate, sin importar los headers
ni el cuerpo. Por eso la extensión ya no llama a OpenCode: levanta un relay
local y apunta el provider a `http://127.0.0.1:<puerto>/v1`.

```
Pi/openCode/CPAMC → http://127.0.0.1:<puerto>/v1/chat/completions → relay → upstream
```

El relay es el mismo en las dos formas: un binario compilado por sistema
operativo, con su runtime adentro, o el script `relay.mjs` que viaja en el paquete
corriendo con Bun. **Si hay Bun, gana Bun**: el binario es el respaldo para una
máquina sin Bun. Con Bun, cada extensión materializa su `relay.mjs` en el slot
versionado `<stateDir>/relays/relay-<versión>/` junto con su closure `core/*.mjs`
y `package.json` (rename atómico); el puntero `relayScript` en
`~/.free-bridge/config.json` dice cuál corre, y nunca se mata un relay que
responde. El detalle está en [Auto-actualización y panel](#auto-actualización-y-panel).

El relay es el único proceso que abre la conexión TLS contra OpenCode. Ahí viven
los headers del gate, el session id, el bloque `<env>` con `Working directory:`
y la tool `read` que exige el gate. La respuesta vuelve byte por byte, sin parsear y sin
reescribir ningún chunk.

Si el cliente consume más lento que el relay, la lectura del upstream espera a
que el búfer de salida emita `drain`. Si la respuesta se cierra o emite un error
durante esa espera, el relay cancela la lectura upstream y libera la entrega
activa de WARP.

### Qué ejecutable elige la extensión

En este orden, y se queda con el primero que sirva:

1. Bun: `PI_FREE_BRIDGE_BUN`, después `bun` en `PATH` (en Windows, `bun.exe`),
   después `~/.bun/bin/bun.exe`. Con Bun usa el `relay.mjs` del slot versionado
   (`<stateDir>/relays/relay-<versión>/`); si falta la closure cae al `relay.mjs`
   empaquetado.
2. `~/.free-bridge/config.json` → `relayBin`, si apunta a un binario que existe y
   cuyo nombre no lleva versión (un `relayBin` viejo con la versión pegada se
   migra solo al nombre canónico).
3. el binario canónico de tu sistema en `<stateDir>/bin/` (canónico
   `~/.free-bridge/bin/`; el layout legado `~/.pi/agent/pi-free-bridge` se migra):
   `relay-windows-x64.exe`, `relay-linux-x64`, `relay-linux-arm64`,
   `relay-darwin-x64` o `relay-darwin-arm64`

Bun va primero aunque haya un binario, y aunque `relayBin` lo nombre a mano: las
dos formas corren el mismo relay, así que lo único que las separa es cómo se
actualizan. Con Bun, la extensión materializa el slot versionado al arrancar y
se actualiza con npm; un binario no lo refresca nadie y sólo se cambia desde el
menú.

Si no encuentra ninguno, el primer request falla y el error dice qué hacer:
instalar el relay desde el menú, instalar Bun (<https://bun.sh>) o apuntarlo con
`PI_FREE_BRIDGE_BUN`. `/free-bridge-doctor` muestra la línea `bun:` con la ruta
resuelta o `MISSING`, y `/health` dice cuál está corriendo: `pid` apuntando a
`relay-linux-x64` es el binario, `bun … relay.mjs` es el script.

### Cuándo el menú ofrece instalar el relay

La regla es una sola: **el ítem existe sólo si Bun no está instalado.**

| Lo que corre | Cómo se actualiza | ¿El menú ofrece el binario? |
| --- | --- | --- |
| `bun <stateDir>/relays/relay-<v>/relay.mjs` | Automático desde el paquete: al arrancar se materializa el slot versionado (versión estrictamente mayor) | No: no hay nada que traer |
| Binario compilado | Sólo desde «Instalar / actualizar relay» o «Instalar / actualizar WARP» en el modelo compartido. npm nunca lo toca | La instalación de Pi sólo lo ofrece si Bun falta |

`visibleMenuIndices` recibe tres hechos y no deriva uno del otro: `bunReady`
—`resolveBunPath()` responde—, `binaryPresent` —hay un binario que el spawn
aceptaría— y `warpReady`. Con el primero se decide el ítem de instalación; los
demás ítems necesitan que el relay pueda correr, o sea `bunReady ||
binaryPresent`; «Reciclar WARP» suma la condición de tener un binario de WARP.

`binaryPresent` ya no copia el orden del spawn: responde otra pregunta —si hay un
binario en disco que el spawn aceptaría como respaldo—, porque el spawn empieza
por Bun. Cuenta un `relayBin` configurado que no lleve la versión en el nombre, y
después el nombre canónico de cualquier asset en `<stateDir>/bin/`. Un
`relayBin` con la versión pegada existe pero **no** cuenta, porque el spawn lo
rechaza (`isVersionedRelayBinName`).

#### Lo que la regla deja afuera, a propósito

Con Bun instalado la fila desaparece y **el binario que quede en disco no corre**:
Bun gana el arranque, así que el binario es respaldo inerte. Se deja ahí a
propósito, para el día que se desinstale Bun: en ese momento el relay vuelve solo
al binario, sin descargar nada.

La puerta que la regla cierra es otra: quien tenga Bun y quiera **fijar** el
binario —congelar una versión, o probar un build— no lo consigue desde el menú, y
poner `relayBin` en el config ya no alcanza, porque Bun le gana igual. Le queda
bajar el asset desde la página de Releases y sacar Bun del medio.

### Auto-actualización y panel

**Slot versionado del relay.** Cada extensión trae su `relay.mjs`. Al arrancar,
si hay Bun, materializa `<stateDir>/relays/relay-<versión>/{relay.mjs, core/*.mjs,
package.json}` en un directorio temporal de la misma ubicación y lo renombra de
forma atómica; actualiza el puntero `relayScript` en
`~/.free-bridge/config.json` sólo si la versión empaquetada es estrictamente
mayor que la materializada. Si falta la closure (`core/*.mjs`) o el `package.json`
del slot, cae al `relay.mjs` empaquetado. Nunca mata un relay que está
respondiendo: la versión nueva espera al próximo arranque. El aviso se calcula
leyendo el puntero con `availableRelayVersion` (no ejecuta el script) y
`relayUpdateNotice` publica en el panel «relay vX disponible, se aplica al
reiniciar».

**Panel web.** El relay sirve `http://127.0.0.1:8788/panel` (mismo origen, sin
abrir puertos nuevos) y se refresca cada 2 segundos leyendo `/health` sin
recargar. La consola se organiza en cuatro paneles: **Estado y egress** (egress local,
exits usables, **Egress actual**, tablas **Salidas** y **Parqueadas**, esta
última con modelos parqueados por modelo), **Configuración** (tarjetas para
WARP modo/reparto, cantidad de salidas y pool, watchdog, reemplazo de salidas
parqueadas y modo de hilo avanzado), **Actividad** y **Modelos**.

Los controles escriben la misma configuración que el menú compartido:
`warpMaxExits` (entero `1..64`) y el reparto se aplican en la próxima petición
sin reiniciar; `pool_size` escribe en la config de `warp-minimal` preservando
las demás claves. Si el proxy declara `capabilities.exit_control.add && remove`
(el build actual lo hace), el panel aplica el cambio **en caliente** sobre el
proxy en marcha: crece con `POST /exits {"count":delta}` y achica con
`DELETE /exit/<id>?drain=true` releyendo `/health` hasta que `desired` coincide
con el valor pedido. La config queda guardada igualmente para el próximo
arranque; un proxy viejo, apagado o que rechaza el cambio conserva el
comportamiento de aplicar al reiniciar y el panel dice qué pasó en realidad. El
estado del panel prioriza el `desired` publicado por el proxy sobre el
`pool_size` del archivo, porque `membership.json` puede imponer otro tamaño al
arrancar. Un valor fuera de rango o no entero se rechaza (`400`) sin escribir;
la escritura es temporal + rename y tolera colisiones.

La consola es accesible y responsive: breakpoints en `1100px` (una columna),
`900px` (barra estática y chips en grilla), `700px` (controles a ancho completo,
objetivos táctiles de `44px`, modos en una columna) y `380px` (botones de fila a
ancho completo). Incluye enlace «Saltar al contenido», `main` enfocable,
gauges con `role=progressbar`, tablas con `caption`/`scope="col"` dentro de
regiones desplazables, etiquetas asociadas a sus inputs, botones con estado
`aria-pressed` y texto de acción/estado coherente, anuncios en `aria-live`,
`aria-busy` mientras una petición está en vuelo, confirmación de Reciclar que
se cancela con `Escape` o a los 5 segundos, contraste AA para texto y bordes de
control, y `prefers-reduced-motion`. El refresco de 2 segundos actualiza también
modo/reparto seleccionados, avisos, tabla del watchdog, versión y monedas sin
pisar lo que el operador está escribiendo.

Si el operador quiere ver el panel desde otro lado, `RELAY_PANEL_PORT` abre una
puerta que sólo contesta `/panel`, `/panel/state`, `/panel/mode`,
`/panel/exit-mode`, `/panel/wire-mode`, `/panel/max-exits`, `/panel/pool-size`,
`/panel/watchdog`, `/panel/warp-pool` y `/panel/recycle` (nunca `/health`,
`/v1` ni el chat);
`RELAY_PANEL_HOST` elige su interfaz y por defecto es `127.0.0.1`. En Docker se
puede usar `RELAY_PANEL_HOST=0.0.0.0` sólo para esa puerta.

### Puerto

Por defecto el relay escucha en `127.0.0.1:8788` y expone `GET /health`, que
devuelve el session id efectivo y de dónde salió, además de versión, modo WARP,
tope de salidas, contadores de la escalera y `refill`:

```json
{"service":"pi-free-bridge-relay","ok":true,"version":"0.9.1","sessionId":"ses_…","sessionSource":"opencode.db","warpMode":"auto","warpMaxExits":4}
```

`sessionSource` dice de dónde salió: `env`, `config`, `pi-harvest`, `service`,
`opencode.db`, `session-diff` o `generated`. El relay escucha siempre en
`127.0.0.1` (nunca `0.0.0.0`). El puerto se puede cambiar con:

1. `PI_FREE_BRIDGE_RELAY_PORT`
2. `relayPort` en `~/.free-bridge/config.json`
3. `8788`

Si el puerto está ocupado, la extensión primero prueba `/health`: si responde
con `{"service":"pi-free-bridge-relay","ok":true}` reutiliza ese relay; si
responde otra cosa, falla con un mensaje que pide elegir otro puerto. Para
liberarlo, cerrá la instancia anterior de Pi o cambiá el puerto:

```bash
PI_FREE_BRIDGE_RELAY_PORT=8790 pi
```

En PowerShell: `$env:PI_FREE_BRIDGE_RELAY_PORT = 8790` y después `pi`.

El relay se apaga solo cuando Pi termina (su stdin se cierra), así que no quedan
procesos huérfanos. Un relay reutilizado pertenece a otra instancia de Pi y no
se toca.

### Cómo verificar que funciona

```bash
node --test test/relay.test.mjs          # helpers del relay — offline
curl http://127.0.0.1:8788/health        # relay vivo
pi -p --no-session --model oc-sdk-zen/deepseek-v4.1-flash-free "Reply with exactly: OK"
```

Dentro de Pi, `/free-bridge-doctor` informa la ruta de Bun (o `MISSING`, cuando
el relay corre desde el binario), el puerto, si el relay está `running`,
`reused` o `not started`, el upstream y el session id con su origen.

## Cosecha de session id (híbrida)

El id lo genera el **cliente**, no el proveedor, y el gate no verifica que haya
nacido de una instalación de OpenCode: verifica el formato (`ses_` + 12 hex + el
resto, ver [El contrato del gate](#el-contrato-del-gate)). Por eso una máquina
**sin OpenCode** no está condenada: cuando no hay nada que cosechar, el relay
**genera** un id con el mismo algoritmo que usa OpenCode y lo reporta como
`generated` (`relay.mjs:364-384` lo genera, `relay.mjs:415-419` lo devuelve).
`test/container/clean-install.sh` lo exige: en una máquina limpia el `/health`
tiene que traer `"sessionSource":"generated"`, así que ese id sintético **se
usa** y el gate lo acepta.

Dicho eso, cosechar sigue siendo preferible a generar: un id que existió en el
store de OpenCode es el que el gate ya vio circular. La cosecha corre **en los
dos lados** (bun-upgrades S2):

- **La extensión (Pi)** cosecha del store local de OpenCode — `opencode.db` vía
  `node:sqlite`, y si falla el archivo más reciente de
  `storage/session_diff/ses_*.json` — y se lo pasa al relay en
  `RELAY_SESSION_PI`. Esto funciona con Pi y OpenCode en máquinas separadas.
- **El relay** cosecha de su propio store cuando nadie le pasa un id.

Precedencia en el arranque del relay (`relay.mjs:385-420`): estos cinco pasos,
en este orden, y se queda con el primero que sirva.

1. **Override del usuario** — `PI_FREE_BRIDGE_SESSION_ID` o `sessionId` del
   config. La extensión se lo pasa al relay en `RELAY_SESSION`, y el origen se
   reporta como `env`, o como `config` cuando `RELAY_SESSION_SOURCE=config`.
2. **Lo que cosechó Pi** — `RELAY_SESSION_PI`, origen `pi-harvest`. Gana sobre
   cualquier cosecha del relay, nunca sobre un override.
3. **El servidor local de OpenCode** — `mintSessionFromService`: se lee
   `~/.local/state/opencode/service.json` (respeta `XDG_STATE_HOME`) y se hace
   `POST {url}/api/session` con Basic `opencode:<password>`. Origen `service`, y
   su id es el que el gate acepta (medido 5/5). **Nunca se arranca el daemon**:
   si el archivo falta, está viejo o el puerto rechaza, se sigue de largo (el
   rechazo tarda ~9 ms, no 2 s).
4. **El store local del relay** — la sesión más nueva de
   `~/.local/share/opencode/opencode.db`, en la tabla `session_v2` (v1 usaba
   `session`), origen `opencode.db`; si eso falla, el archivo `ses_*.json` más
   reciente por mtime en `~/.local/share/opencode/storage/session_diff/`, origen
   `session-diff`. Se abre en modo lectura y cualquier falla se ignora.
5. **Generado** — mismo algoritmo de OpenCode, origen `generated`.

Las sesiones que emite el servidor local persisten en `opencode.db` igual que
las de uso real, así que el paso 4 las encuentra cuando el paso 3 no está
disponible.

El paso 5 es el que hace que una máquina **sin OpenCode instalado** arranque el
relay en vez de fallar. Antes el relay se negaba a arrancar con una línea
pidiendo correr OpenCode; ahora genera el id y sigue.

Para ver el id efectivo y su origen: `/free-bridge` → «Estado del relay». Ya no
hay comando para forzar un id a mano, pero `sessionId` en el config sigue
mandando si lo escribís vos:

```json
{
  "sessionId": "ses_…"
}
```

`PI_FREE_BRIDGE_SESSION_ID` pisa al config. Cualquiera de los dos gana sobre la
cosecha; si querés volver a la cosecha, borrá la clave del config y reiniciá Pi.

## El contrato del gate

El tier gratuito de OpenCode solo atiende requests que parecen venir del cliente
oficial. Medido el 2026-10-14 capturando un request vivo de Pi a través de un
forwarder local y bisecteándolo; `HANDOFF.md` §4 de este repo tiene toda la
evidencia.

**Superficie:** `https://opencode.ai/inference/v1/chat/completions`
(`/zen/v1` responde 403 duro a todo cliente que no sea el oficial). Pi no habla
con esta superficie: habla con el relay, que reenvía acá con su propio runtime.

**Headers** — se requieren cinco, ni uno más (los fija el relay):

| Header | Valor |
|---|---|
| `content-type` | `application/json` |
| `user-agent` | debe contener `opencode/` |
| `authorization` | cualquier bearer; el puente usa la literal `public` (no hace falta key) |
| `x-opencode-session` | session id válido en el server |
| `x-opencode-session-id` | el mismo valor |

`x-opencode-client`, `x-opencode-project` y headers extra no son necesarios y **no
existe** regla de conteo (una revisión anterior de este doc decía ≥7; eso se midió
sobre un body inválido y está obsoleto).

**Respuesta** — el status y el `content-type` del upstream pasan tal cual, y un
error conserva además su `retry-after`: cuando el gate corta por cuota esa
cabecera trae los segundos reales hasta el reset, así que el cliente no necesita
calcular medianoche UTC ni adivinar su zona horaria. El resto de los headers del
upstream no salen del relay.

**JSON sin streaming:** si el cliente envía explícitamente `stream: false`, el
relay mantiene `stream: true` hacia upstream y agrega una respuesta exitosa
`text/event-stream` antes de enviar las cabeceras. Devuelve
`application/json` con `object: "chat.completion"`, metadatos, elecciones por
índice, contenido, llamadas a herramientas reconstruidas, motivos de finalización
y uso de tokens. `stream: true` y el campo omitido conservan los bytes SSE; las
respuestas no SSE y los errores HTTP se conservan sin transformación.

La agregación acepta hasta **32 MiB inclusive de bytes SSE recibidos**. Si supera
ese límite, un evento `data` contiene JSON inválido, falla la lectura o termina
sin `[DONE]`, devuelve un error JSON HTTP **502**, nunca una respuesta parcial
exitosa. El relay cancela la lectura pendiente al rechazar la respuesta o perder
al cliente y mantiene el contador de entregas WARP durante toda la agregación.
No añade opciones de configuración.

**Body:**

- `stream: true` hacia upstream (`stream: false` directo al gate → 403)
- un mensaje inicial `system` o `developer` (contenido y longitud libres)
- un array `tools` con una tool llamada **`read`**. Es el único nombre que el gate
  inspecciona: `[read]`, `[read, grep]` y `[bash, read]` pasan en cualquier orden
  y posición; `[bash]`, `[grep, find, ls]`, `[]` y la ausencia de `tools` se
  rechazan (medido contra el gate en vivo el 2026-11-18, con dos modelos). `bash`
  no se inspecciona.

**Rol del mensaje y campo de tokens:** el puente registra **cada** modelo de
`oc-sdk-zen` con `compat: { supportsDeveloperRole: false, maxTokensField:
"max_tokens" }`, porque el gate acepta `system` y `max_tokens`. Si el `compat` se
deja sin definir, `detectCompat` (`pi-ai/dist/api/openai-completions.js:1260`)
trata al provider como endpoint estándar — `baseUrl` loopback y un id propio — y
resuelve `supportsDeveloperRole: true` y `max_completion_tokens`; con eso
`openai-completions.js:887` emite `role: "developer"` para todo modelo con
`reasoning: true`. Medido el 2026-10-14 por el relay: con `system` responden
**11/11** modelos registrados; con `developer`, 10/11 — `inkling-2-small-free`
devuelve `400 upstream failed: [airlock_error] invalid request: unknown variant
'developer', expected one of 'system','user','assistant','tool'`. El cliente de
referencia (OpenCode, `@ai-sdk/openai-compatible`) manda `system` para sus 134
modelos, así que ése es el contrato real. Es un default del provider aplicado por
**merge**, no por reemplazo: `deepseek` conserva
`allowsSyntheticReasoningContentForToolCalls: false` y `kimi` conserva
`requiresReasoningContentForToolCalls: true` + `thinkingFormat: "zai"`. No se
aplica a `nvidia` ni a `opencode-go`, donde `developer` puede ser correcto.

**Session id:** el id lo genera el **cliente**, no el proveedor. Es `ses_` + 12
hex de un contador de milisegundos (+ secuencia intra-ms) + 14 caracteres
alfanuméricos aleatorios, tal como lo arma
`packages/schema/src/identifier.ts` de OpenCode. Nada lo firma ni lo registra:
verificado reproduciendo 8 ids reales de `session_v2` con esa fórmula (8/8). Por
eso el formato importa — los 12 primeros **tienen** que ser hex — pero ninguna
máquina necesita tener OpenCode para conseguirlo. El paquete **no incluye**
ningún id: el relay lo resuelve al arrancar, con la cadena de cinco fuentes que
está en [Cosecha de session id](#cosecha-de-session-id-híbrida).

**Tamaño del cuerpo:** el relay acepta como máximo 32 MiB (`32 * 1024 * 1024`
bytes) por request, contados a medida que llegan los fragmentos del cuerpo; el
límite es fijo y no se configura. Un cuerpo mayor se responde con `413` y el
JSON de error habitual (`{"error":{"message":…}}`) antes de tocar el upstream,
la selección de egress o WARP, así que esa request nunca sale del proceso. Un
cuerpo que entra exacto en 32 MiB se reenvía con normalidad.

### Requests sin tools (compactación, `/compact`, resúmenes de rama)

El requisito de `tools` aplica a **toda** request, y las llamadas one-off de Pi arman
su contexto con un system prompt y **ninguna tool** — por eso fallaban mientras el
turno normal de conversación funcionaba. El rechazo llega como **`429
FreeUsageLimitError`** ("Free usage limit reached… subscribe to OpenCode Go") con un
`retry-after` de ~19,5 h: idéntico a una cuota agotada aunque la cuota esté intacta.
El `403 FreeTierError` ("can only be used from within OpenCode") es la otra cara
del mismo rechazo, la que ve el cliente oficial cuando su array pierde `read`
(opencode#51315). Ninguno de los dos es cuota:

- `pi-coding-agent/dist/core/compaction/compaction.js:498` — `buildSummarizationContext`
  arma el contexto con un system prompt y un mensaje `user`; sin `tools`.
- `pi-coding-agent/dist/core/compaction/branch-summarization.js:224` — la misma forma
  para el resumen de rama.
- `pi-ai/dist/utils/transcript.js:41` — `getCurrentTools` resuelve las tools
  replayando en orden cada delta `toolsAdded`/`toolsRemoved` de los system messages.
- `pi-ai/dist/api/openai-completions.js:600` — `params.tools` sólo se agrega cuando el
  transcript resuelto trae tools, así que un contexto sin tools no manda el array.

El relay completa el array `tools` en el wire antes de reenviar: si falta o está
vacío, inyecta una declaración mínima de `read` y fija `tool_choice` en `"none"`
para impedir que una petición sin herramientas propias la invoque.
Si ya hay herramientas, agrega `read` sólo cuando falta y conserva `tool_choice`
tal como lo envía el cliente, incluso si está omitido. Esto incluye `"auto"`,
`"required"` y selecciones de funciones específicas: la declaración añadida
también puede participar en la selección del modelo. El relay no añade
implementaciones que ejecuten esa herramienta. Un array que ya trae `read` pasa
intacto — el conjunto del explorador (`read`, `grep`, `find`, sin `bash`) es el
caso normal.

Inyectar un nombre que el agente no tiene le ofrece al modelo una tool que el host
no puede ejecutar (`Unknown tool name`), así que se inyecta sólo el nombre que el
gate exige y ningún otro. `bash` no se inspecciona. La misma regla aplica al bloque `<env>`: se agrega sólo si
el system prompt no lo tiene.

`gateRequestContext` sigue en `index.ts` como implementación de referencia a
nivel de contexto y la ejercita `test/gate-tools.mjs`; el camino de ejecución de
Pi ya no la usa. La resolución de tools de Pi está reimplementada en forma local
porque `@earendil-works/pi-ai` lo provee el host y no se resuelve desde la
carpeta de este paquete (un import estático falla con `ERR_MODULE_NOT_FOUND` y
rompe los tests independientes), así que el puente no le agrega ninguna
dependencia en runtime.

## Egress WARP en detalle

[`warp-minimal`](https://github.com/Deury08/warp-minimal) es el proxy que aporta la
salida (puerto `127.0.0.1:8789`, `warp_enabled` opcional). Es un proyecto aparte
del relay: registra las salidas WARP, publica su pool en `/health` y expone
`/swap` y `/recycle`. De él vienen la salida alternativa cuando el egress directo
está bloqueado o saturado de rate limit.

### Para qué sirve WARP

WARP es la red de Cloudflare, y acá sirve para una sola cosa: **cambiar la
dirección desde la que salís a internet**. El tier gratuito tiene un límite
diario por dirección, así que cuando esa dirección se agota el servicio deja de
contestar hasta el día siguiente. Salir por otra dirección te devuelve el
servicio sin esperar.

Cuándo te importa: si nunca te apareció un corte por límite, `auto` es todo lo
que necesitás y casi no vas a notar que existe. Si un día trabajás mucho, `on` te
da una segunda dirección sin que hagas nada. Y si algo se traba en el medio,
`/free-bridge-warp-recycle` pide una dirección nueva en el momento.

### Los tres modos y la regla invariante

Tres modos (bun-upgrades S5):

- **`off`** (default): todo directo; el relay nunca toca WARP.
- **`auto`**: directo primero; si llega un `429` **antes del primer byte**, el
  mismo request se reintenta por WARP. Si un request solo sale por WARP, los
  siguientes prueban WARP primero (con local de backoff, así un WARP caído no
  rompe el puente).
- **`on`**: todo por WARP; si WARP no responde, el request falla con el
  diagnóstico de egreso.

Regla invariante: **no hay failover a mitad de stream.** Si la conexión muere
después del primer byte, el stream termina tal como está — reintentarlo
corrompería la respuesta SSE.

### Modo del cable (v1 / v2)

El ítem «Protocolo: v1 / v2» del menú abre un selector con las dos versiones y marca
cuál está activa, igual que el comando directo que ya no existe. Se guarda como
`wireMode` en el mismo config y el relay lo relee en cada request, igual que el
warp: no hay que reiniciar ni reiniciar Pi. Por defecto es `v1`, los cinco
headers que ya manda toda instalación; `v2` agrega `x-session-affinity`,
`X-Session-Id` y `x-opencode-client`. `RELAY_WIRE_MODE` (env) gana sobre el
archivo. `x-opencode-project` queda afuera a propósito: el bridge no tiene
concepto de proyecto y un id inventado sería una variable más en la medición que
este modo existe para hacer.

### Hot reload

El relay relee `warpEnabled` del config en **cada request** (la extensión se lo
pasa por `RELAY_CONFIG_PATH`), así que cambiar el modo desde el menú WARP no
reinicia ni mata el relay: el pid sobrevive y el cambio aplica en el próximo
request. Si el archivo está malformado o ilegible, el relay conserva el último
modo conocido y avisa una sola vez por stderr, sin tirar ningún request. La
excepción es `PI_FREE_BRIDGE_WARP_MODE`: si existe, pinna el modo hasta que lo
desactives (no lee el config; `warpModeSource` en `/health` dice `env` en ese
caso y `config` cuando el modo viene del archivo).

En los errores ≥ 400 el relay loguea un snapshot acotado del cuerpo del upstream
(stderr) y lo devuelve byte-exacte, con pista específica de session id ante
`429`.

### Qué mide ese `429`

El free tier cuenta por **IP de egress** y por **día calendario UTC**, no por
cuenta ni por sesión. El 429 trae `Retry-After` con los segundos que faltan para
las 00:00 UTC, y **no hay decaimiento por inactividad**: una IP quemada se libera
en el cambio de día UTC, no antes, así que dejarla descansar no devuelve nada.
Además una IP que sigue siendo "nueva" (`lifetimeCount < dailyLimit * 7`,
contador que nunca se resetea) tiene el doble de cuota diaria que una ya
establecida: rotar de IP también preserva el presupuesto de la IP local. Fuente
y detalle en `odd/tasks/warp-429-retry.md` S2-S3.

### Reenvío tras rotación

Cuando la respuesta que iba a entregarse es un `429`, el relay rota la IP de
egress de WARP (`POST /recycle`) y espera a que la rotación quede **confirmada**:
`recycling` volvió a `false` **y** además se observó `recycling: true` en algún
momento del poll, o la lista de `exits[]` cambió contra el snapshot tomado justo
antes del `POST`. `recycling: false` solo no alcanza: es el estado de reposo de
un pool sano, así que no prueba que el recycle haya corrido.

Con la rotación confirmada hace **un** reenvío, y nada más:

- Antes de rotar — por los **dos** caminos: el reenvío y la rotación automática
  de `auto` cuando la cadena cayó al local — espera a que no queden respuestas
  **entregándose** por WARP. Un
  request que ya pasó el gate se completa solo; rotar lo mataría sin necesidad.
  La espera no tiene reloj — si el otro tarda 40 segundos, esperás 40. Solo hay
  una válvula de **120s** por si un stream quedó colgado, y cuando se dispara lo
  deja escrito en el log. Un request que todavía espera headers no se cuenta:
  esa IP ya está quemada y se va a comer su propio `429` igual.
- El `POST /recycle` va **después** de esa espera. Si se manda antes, el túnel ya
  se está cayendo y esperar no salva nada.
- Si el cliente que comió el `429` ya se fue, no se rota: nadie va a reenviar,
  y esperar para después tirar el túnel solo le costaría el reintento a los
  demás.
- Sale siempre por el egress WARP, porque la IP nueva vive ahí sin importar el
  orden que haya usado `auto` (el disparador es todo el request: basta un `429`
  observado en WARP, aunque después un fallback local haya respondido).
- Solo antes del primer byte downstream: durante los hasta 10s de la ventana de
  rotación el cliente no recibe nada. Es la misma regla de siempre — un stream
  empezado no se puede replicar.
- Solo se entrega un reenvío **sin error** (`status < 400`). Cualquier reenvío
  rechazado — `429`, `5xx` u otro `4xx` (`400`/`401`/`403`) — se descarta: se
  entrega el `429` original **byte-exact** y el status real queda en el `stderr`.
  Nunca un error sintético y nunca un `429` real escondido. Lo mismo si la
  rotación no se confirma dentro del timeout o si el reenvío ni siquiera sale.
- `off` no cambia en nada: su orden de egress es solo local, así que nunca hay
  un `429` de WARP que dispare el reenvío.
- `/health` publica `warpResends` (reenvíos que salieron bien) y
  `warpResendEnabled` (si el mecanismo está activo en este proceso).
- `RELAY_WARP_RETRY_AFTER_RECYCLE=0` lo apaga del todo, sin tocar el resto.

### Egress fresco, historial de rotaciones y guardia de ruta

Adoptado de LarpCode (ver `LICENSE`, Third-party notices), todo del lado del
bridge: el proxy sigue siendo agnóstico y nunca recibe datos de cuota.

- **Guardia de ruta directa vs túnel** (`core/warp.mjs`: `parseTraceEgress`,
  `probeWarpRouteMismatch`, `warpRouteMismatch`): compara la IP de egreso del
  trace pedido a través del túnel con la del trace directo (`warp=off`). Si son
  la misma, hay un WARP/VPN del sistema anidado delante y el tráfico que sale
  directo quema cuota compartida aunque el trace del túnel dé `warp=on`. Es
  diagnóstico: `warpTrafficReport` suma una línea y nada más; un lado desconocido
  (trace caído, sin `ip=`) nunca cuenta como mismatch.
- **Confirmación de exit fresco** (`relay.mjs`: `freshExitRejection`): un id de
  salida nuevo no garantiza un egress nuevo. Tras confirmar el reemplazo, el
  relay lee `/exits` antes y después y rechaza la rotación si la IP nueva es la
  misma que la salida que se fue (`same_ip`) o cae en un `/64` que el ledger
  tiene parkeado (`prefix_burned`). Desconocido no es rechazo. El proxy no se
  entera de nada: el cotejo ocurre contra el ledger local.
- **Historial de rotaciones** (`relay.mjs`: `RotationHistory`, archivo
  `pi-free-bridge-warp-rotations.json` junto al ledger, override
  `RELAY_ROTATION_HISTORY_PATH`): una entrada por rotación con `exit_before`,
  `exit_after`, `ip_before`, `ip_after`, `status` (`ok`/`rejected`), `error` y
  `via`. `rotationIpUsage` cuenta cuántas veces se rotó hacia cada IP, con la
  misma clave canónica que el ledger. Se escribe atómico y best-effort: si el
  disco falla, la rotación sigue en pie.
- **Canonicalización de IP** (`quotaEgressKey`): `::ffff:a.b.c.d` (y su forma
  hex), brackets y zone-id (`fe80::1%eth0`) caen en la misma clave que la
  dirección IPv4/IPv6 simple, para que una IP quemada no se esconda detrás de
  otra grafía.

### Escalera de recuperación: swap apuntado antes que recycle

Un `429` de WARP ya no tiene la rotación dura como único paso. La escalera va de
menor a mayor costo:

1. **Un intento por IP.** El `429` se atribuye a un exit concreto leyendo el
   contador `served` de `/health` —túneles abiertos por ese exit, no requests—:
   snapshot antes del intento, snapshot después del `429`, y sólo un delta de
   exactamente 1 sobre un único exit cuenta como evidencia. Con el mapa dudoso o
   vacío **no se rota**: se entrega el `429`, y el escape forzado es el comando
   manual.
2. **`POST /swap` apuntado por id.** Reemplaza sólo ese exit: un enrolamiento en
   vez de N, y el pool sigue sirviendo por el otro. Un `202` es **aceptación**, no
   cambio: el `target` queda en `draining` y la salida nueva aparece cuando el
   drain termina. `409` (no hay standby) y `404` (id desconocido) son respuestas:
   no se insisten.
3. **La espera del cambio, y después un reintento por la salida nueva.** El relay
   relee `/health` hasta que la salida drenada desaparezca **y** aparezca un id que
   antes no estaba, y sólo entonces reenvía. Reenviar antes sale por la standby —la
   única que sirve mientras la otra drena—, que puede estar tan limitada como la
   que dio el `429`: se gastaría un enrolamiento para reintentar contra una IP
   quemada. No hay plazo propio: la espera termina cuando el pool cambia o cuando
   **el cliente se va**, lo que pase primero. Si el cliente se fue primero, se
   entrega el `429` original byte-exacto y el swap sigue solo en segundo plano, así
   el request siguiente ya encuentra la salida nueva. La espera medida contra el
   drain real no es corta: 120 s una vez, 183 s otra, y la válvula del proxy sólo
   se abre al vencer, no antes.
4. **`/recycle`** sólo si ese reintento también da `429`. Es el único paso que
   corta los streams en vuelo —incluido el tuyo—, así que va último, y también
   espera a que el pool muestre las salidas nuevas antes de reenviar. En esa ruta
   el presupuesto de confirmación de 10 s ya no manda cuando hay cliente: era el
   mismo error, porque contra el drain medido toda rotación exitosa se reportaba
   como `not_confirmed`.
5. **Un reintento más**, y si tampoco: el `429` original byte-exacto.

Acotada por construcción: dos intentos extra como máximo, nunca un loop.

Dos detalles que costaron encontrar:

- Un `202` con `{"ok":false}` (o un `/recycle` rechazado) significa que **otro**
  swap o recycle tiene el estado del proxy: no pasó nada, así que no se cuenta
  como acción. Sólo un `202` puede decir `ok:false` y significarlo; un `409`/`404`
  llega con status de error y ahí el status es la respuesta.
- Si el proxy no tiene `/swap` (binario viejo, o stack WireGuard que responde
  `501` en texto plano, o un `404` sin el motivo `unknown_exit`), el relay lo
  detecta, avisa **una vez** y sigue rotando duro. Reintentar contra una ruta que
  no existe sólo gasta intentos.

### Reparación en caliente de una salida parkeada

Cuando el proxy declara `capabilities.exit_control.add === true` y
`capabilities.exit_control.remove === true`, el relay ya no recicla el pool
entero para sacarse de encima una salida en `cooldown`: manda
`DELETE /exit/<id>?drain=true` sobre **esa** salida (las demás siguen sirviendo y
sus streams no se cortan) y pide una salida nueva con `POST /exits {"count": 1}`.
El alta es asíncrona: el relay espera hasta ver una salida nueva usable
(`healthy` o `in_use`) en `/health` antes de dar la reparación por confirmada.

- `drain=true` es el default a propósito: la salida parkeada no tiene tráfico,
  pero si le quedan streams vivos el proxy los deja terminar antes de cerrar el
  túnel.
- Sólo son candidatas las salidas en `cooldown`; `in_use`, `draining`, `removing`
  y `starting` nunca se dan de baja.
- Si el proxy no declara `exit_control` (build legacy), el relay no llama a los
  verbos nuevos y el recycle de siempre sigue siendo el camino.
- Si la baja se rechaza antes de tocar nada (`409 no_standby`, `404 unknown_exit`,
  `409 op_in_progress`, `500 state_write_failed`), el relay cae al recycle de
  siempre.
- El event log registra `exit_remove_ok` / `exit_remove_refused` /
  `exit_remove_failed`, `exit_add_ok` / `exit_add_refused` / `exit_add_failed` y
  `hot_exit_ok` / `hot_exit_failed`.

### Parking de la IP local

Un `429` en el egress **local** no es lo mismo que uno en WARP: el relay no puede
rotar la IP física de tu casa, así que la única salida honesta es esperar. Cuando
el local devuelve `429`, el relay lee el `retry-after` **de esa misma respuesta**
y no vuelve a ofrecer local primero hasta ese momento más 10s de margen.

- El número sale siempre del header. Nunca de calcular medianoche UTC ni de
  adivinar tu zona horaria.
- Si el header falta o no es un entero de segundos, no se parkea nada: se
  prefiere un intento de más antes que inventar un reset.
- Local **no se saca** de la cadena, solo baja al segundo lugar: si WARP está
  caído, el pedido igual sale por local y recibe su `429` en vez de un `502`. Un
  request rechazado por el gate no consume cuota, así que ese fallback es gratis.
- Solo aplica a `auto`. En `off` el orden sigue siendo solo local y en `on`
  nunca se usa local.
- `/health` publica `localParkedForMs`: 0 significa que local volvió a estar
  disponible.
- El parqueo no sobrevive a un cambio de IP: al parquear se guarda la IP pública
  local en el ledger (`local_ip`, consultada a un echo best-effort) y el relay la
  revalida al arrancar y cada 5 minutos mientras el parqueo siga vivo. Si la IP
  cambió, el parqueo se levanta y la entrada `local` se borra del ledger, así el
  panel deja de mostrarlo como parkeado. Sin respuesta del echo no se levanta
  nada: un parqueo sin evidencia se conserva.
- El estado se persiste en el ledger (S10) y se relee al arrancar.

### Watchdog de salidas (encendido por defecto)

Encendido por defecto: si la clave `watchdog` falta o es `true`, el watchdog ya
sondea. Se apaga solo con `"watchdog": false` o `enabled: false`, o desde el
panel (bloque «Watchdog de salidas») o los menús de Pi y de OpenCode (ítem
«Watchdog de salidas»). Cada cuánto corre se configura en el panel o en el
config JSON en **segundos** (mínimo 1, máximo 86400, default 60) y el modelo es
fijo y configurable; si se omite el modelo, el watchdog usa el primer modelo
gratis que publica el catálogo. El panel expone también el modo de hilo
(`wireMode`: `v1`/`v2`, ruta `POST /panel/wire-mode`); si `RELAY_WIRE_MODE` está
fijado por entorno, el relay rechaza el cambio desde el panel.

```json
{
  "watchdog": { "enabled": true, "intervalSeconds": 60, "model": "deepseek-v4.1-flash-free" }
}
```

También acepta el atajo `"watchdog": true` (equivalente a activado con los
defaults). Para apagarlo: `"watchdog": false`.

### Reemplazo de salidas parqueadas (`warpPool`)

Parquear una salida es siempre obligatorio; **retirarla y pedir otra** (hot-exit)
es caro (enrollment MASQUE y una IP nueva que puede venir quemada), así que la
regla es condicional y compartida por el watchdog y el tráfico real:

- Si al parqueo le queda **≤ `minParkSecondsToReplace`** (default **600 s**), se
  espera: no se reemplaza. Un parqueo corto no justifica enrollar otra salida.
- Si le queda más (los 429 reales del gate suelen traer ~1 hora), se parquea y
  se reemplaza, salvo que el reemplazo no alcance a restaurar el piso
  `minUsableExits` (default **1**): con `usableAfterPark + 1 < minUsableExits`
  no se reemplaza (`pool_floor`).
- Como máximo **`maxReplacesPerTick`** (default **2**) reemplazos por tick; el
  resto queda `tick_cap` para el tick siguiente.
- Sin dato de vencimiento en el ledger, el parqueo cuenta como largo.

Se configura en la clave `warpPool` del config JSON y se edita en vivo desde el
panel (bloque «Reemplazo de salidas parqueadas», `POST /panel/warp-pool`):

```json
{
  "warpPool": { "minParkSecondsToReplace": 600, "minUsableExits": 1, "maxReplacesPerTick": 2 }
}
```

El resultado de cada decisión queda en `watchdog.lastHotExit` (por salida:
`retired`, `reason` — `long_park`, `short_park`, `tick_cap`, `pool_floor` — y
`remainingMs`) y en el log de eventos (`watchdog_replace_decisions`,
`hot_exit_skipped`).

En cada tick el relay también **muestrea la IP pública local** (`verifyLocalIp`,
mismo echo que la revalidación del parqueo local), como máximo una vez cada
`LOCAL_PARK_RECHECK_MS` (5 min) y en paralelo con el modelo y el detalle de
salidas; la publica en el panel (`egress.local.ip` / `ipCheckedAt`, con la edad
de la última comprobación) y, si hay un parqueo local vivo cuyo `local_ip` no
coincide, confirma el cambio con una segunda muestra antes de levantarlo. Al
arrancar, la IP observada se siembra desde el ledger si estaba persistida; en
modo `auto` la salida local es la primera, así que un cambio de IP deja de quedar
invisible hasta que expire el reloj.

En cada tick el relay manda **una petición mínima por cada salida usable**
(`max_tokens: 1`, `stream: true`, con el `<env>` y la tool `read` que exige el
gate), cada una por la credencial de su salida:

- `429` en una salida → se la parkea para ese modelo en el ledger. Si el proxy
declara `capabilities.exit_control.{add,remove}`, además se la retira
(`DELETE /exit/<id>?drain=true`) y se pide una salida nueva (`POST /exits`).
- Cualquier otra respuesta → la salida queda sana y se anota su último estado.
- El sondeo no cuenta como tráfico de usuario: no toca los contadores de la
escalera (`warpCrossExitAttempts`, `warp429Streak`, `lastRequestTrace` ni la
salida preferida). Corre de a un tick por vez (`in_flight`) y el timer revisa el
archivo de config cada segundo, así que cambiar el intervalo no requiere
reiniciar el relay.
- `/panel/state` publica `watchdog`: el ajuste vigente (`enabled`,
`intervalSeconds`, `model`), si hay un tick corriendo, el último tick, los
contadores de sondas y parqueos, y el último resultado por salida.

### Instalación desde Pi (opción 2)

Si activás `auto` u `on` y no hay WARP vivo ni binario configurado, Pi abre un
diálogo de confirmación y, si aceptás, descarga la última release de
`github.com/Deury08/warp-minimal`, verifica su sha256 contra `checksums.txt` del
propio release, la instala en `~/.pi/agent/pi-free-bridge/warp/` y levanta el
proceso. Nada se baja sin tu consentimiento explícito, y si el download falla el
modo queda configurado con un warning (`auto` sigue funcionando directo).

### Config compartida con `warp-minimal`

El archivo `~/.pi/agent/pi-free-bridge/warp/config.json` es **del binario**:
`warp-minimal` lo obedece, y la extensión lee **el mismo archivo** para las claves
que ambos tienen que acordar. **No se crea ni se reescribe nunca**: si no existe,
todo va a los defaults compilados (`127.0.0.1:8789`, `/health`). Lo escribís a
mano (o el plugin, si algún día lo necesita) solo para una configuración especial.

Merge **por clave**, no todo-o-nada: lo que está en el archivo manda, lo que
falta cae al default.

| Clave | Quién la lee | Default |
|---|---|---|
| `listen` | ambos (`host:puerto`, también `:puerto`, `puerto` o `[::1]:puerto`) | `127.0.0.1:8789` |
| `health_path` | ambos | `/health` |
| `pool_size`, `stack`, `log_path` | solo `warp-minimal` | — |

**Destino remoto:** si `listen` apunta fuera de loopback (otra PC o contenedor),
es válido. En ese caso la extensión **solo verifica**: nunca intenta lanzar un
binario que vive en otra máquina. Con destino loopback sí lo lanza cuando no
responde.

Un valor ilegible (typo, tipo equivocado) cae al default y `/free-bridge-doctor`
lo reporta como `defaults`, no como si hubiera salido del archivo. Si movés el
`listen`, el relay arranca con la nueva URL y se reinicia solo cuando la URL
resuelta cambia respecto de la que tenía al nacer.

## Qué registra

Los modelos gratis que el servicio publica **en ese momento**. La extensión no
trae una lista adentro ni la saca de un archivo local: le pide el catálogo al
relay (`/models`), y el relay se lo pide a la superficie del servicio.

El filtro es sobre el precio **declarado**: un modelo entra si su costo de
entrada y de salida son cero, y se descarta si el precio **no se puede leer**.
Un precio ilegible no es un precio cero, y adivinar ahí significaría anunciarte
como gratis algo que te puede costar cuota.

Dos detalles del filtro, ambos medidos, que conviene tener presentes:

- El precio del upstream viene anidado (`cost.text.<input|output>.price`), no
  plano como en el archivo de caché viejo de OpenCode: leer sólo números planos
  clasifica como pagado a todo el catálogo del vendor.
- El relay informa cuántos modelos descartó (`skipped`). Ese número no es un
  veredicto: «no se pudo leer el catálogo» y «el servicio no ofrece modelos
  gratis» son respuestas distintas y el menú las muestra distinto.

Excluidos a propósito:

- `muse-spark-1.2-contributor-free`, `muse-spark-1.3-contributor-free`,
  `jev-1.13-free` — la superficie responde `400 ModelProtocolUnsupported` sobre
  chat/completions (y `403` en `/messages`). Fuera del picker para que no generen
  warnings al arrancar.

## Referencia de comandos y menú

Todo lo que expone el puente en un solo lugar. Elegí por síntoma: ver
[Qué comando, cuándo](#qué-comando-cuándo).

### Dentro de una sesión de Pi (slash commands)

Sólo quedan **tres comandos registrados**. Todo lo demás vive en un menú,
porque cada comando registrado ocupa una línea del autocompletado — y los
alias también aparecen ahí, así que no son una salida.

| Comando | Qué hace | Cuándo usarlo |
|---|---|---|
| `/free-bridge` | Abre el menú. **No toma argumentos** | Siempre que quieras hacer algo: es la puerta de entrada |
| `/free-bridge-warp-recycle` | Recupera el egress WARP ahora, por el paso más barato primero: lee el pool y hace recycle si sólo una salida puede servir o si alguna está parkeada en el cool-down de 30 minutos del proxy; si no, hace un swap apuntado de la salida en uso y vuelve a leer el pool después de cada swap aceptado, parando cuando queda una sola sirviendo. Nunca arranca un swap que dejaría el pool sin salidas, porque el drain retiene esa salida hasta 120 s. Espera a que no haya respuestas entregándose por el túnel e informa cada paso, no un veredicto. Es el mismo cuerpo que el ítem «Reciclar WARP» del menú | Cuando un `429` te mató el turno y la rotación automática no llegó. Está directo justamente para eso: en una incidencia no querés navegar un menú. **No lo corras desde una sesión que esté usando el bridge**: el swap cambia el exit debajo de tu propia respuesta |
| `/free-bridge-doctor` | Diagnostica y repara por qué faltan los modelos en el picker. No está en el menú: es un comando de diagnóstico, no una acción de uso diario | Falta un modelo en el picker |

### El menú de `/free-bridge`

Dos niveles: primero el **sector**, después la acción. Un sector cuyas acciones
están todas ocultas no se ofrece, así que el menú nunca abre en un callejón.

| Sector | Acción | Qué hace |
|---|---|---|
| **Relay** | Instalar / actualizar relay | Baja el binario del relay, verifica el `SHA256SUMS` publicado, lo instala y reinicia el relay. **Pregunta antes** y guarda el binario que corría como `.prev`: si el nuevo no responde `/health`, vuelve solo al anterior |
| **Relay** | Estado del relay | URL, proceso, versión, `/health`, session id y su origen, modelos, WARP, cable y Bun |
| **WARP** | Modo: on / off | Muestra el modo actual y lo cambia (`off`, `auto`, `on`); sin `warp-minimal` arriba, ofrece instalarlo |
| **WARP** | Instalar/actualizar warp | La etiqueta dice el estado: `al día (0.4.0)`, `hay 0.4.1, corre 0.4.0`, `última publicada: …` si no hay registro, o que no se pudo verificar. Se elige **siempre descarga** la última release y reemplaza el archivo. Es la única acción que **detiene el proxy**; muestra el costo y pide confirmación |
| **WARP** | Reciclar WARP | Lo mismo que `/free-bridge-warp-recycle` |
| **Red** | Protocolo: v1 / v2 | Muestra el modo actual y lo cambia |
| **Sesión** | Modelos | Lista los modelos gratis efectivamente registrados y de dónde salieron |
| **Sesión** | Refrescar sesión | Vuelve a pedir el catálogo gratis al servicio y re-registra el provider **en vivo**, sin reiniciar Pi |

El modo de WARP y el protocolo muestran el estado actual en la etiqueta antes de
que elijas, así el toggle nunca es una adivinanza.
Si una variable de entorno fija el valor
(`PI_FREE_BRIDGE_WARP_MODE`, `RELAY_WIRE_MODE`), el menú te lo dice en vez de
fingir que lo cambió.

**El menú muestra sólo lo que podés usar.** No es una lista fija: en una máquina
recién instalada, sin relay y sin WARP, el único sector con acciones es **Relay**
—«Instalar / actualizar relay»— porque las demás sólo podrían fallar. Con Bun presente, «Instalar / actualizar relay» no aparece: npm ya trae el
relay. Con un relay corriendo, «Instalar/actualizar warp» sí, aunque no haya
binario de WARP todavía: esa fila es cómo se instala. «Reciclar WARP» se suma
recién cuando hay un binario al cual pedirle la rotación. La lista se arma en cada entrada al menú, así
que si instalás algo, la próxima vez está ahí.

### Dos nombres, no uno por versión

En `~/.pi/agent/pi-free-bridge/bin/` hay como mucho dos binarios (en Windows, los
mismos nombres terminando en `.exe`):

```
relay-linux-x64        el que corre
relay-linux-x64.prev   el que corría antes, sólo para volver
```

La versión no está en el nombre del archivo (antes sí, y «volver atrás» era
adivinar cuál de los viejos servía). Ahora hay una regla que se sostiene sola:
**lo que se llama `current` respondió `/health` al menos una vez, y `.prev`
también**. Una versión que falla se borra, nunca se conserva — así `.prev`
siempre es una compilación que ya sabemos que arranca.

Si nunca hubo un `.prev` (primera instalación) no hay a qué volver: la
extensión lo dice y no deja nada instalado, a medias. El binario que falló se
borra, pero el episodio queda en `bin/failed.log`, con la versión y el motivo:
borrar la evidencia junto con el binario dejaría un fallo sin historia.

**La versión del relay se puede preguntar.** `/health` publica `version`, y el
relay que corre lo dice aunque no lo hayas instalado vos (`bun relay.mjs`, un
binario viejo en el PATH, un archivo copiado). Sirve para mostrarla y para
diagnosticar: «corriendo v0.4.0».

**Pero la versión no es un contrato.** La extensión no se niega a funcionar
porque un número parezca viejo: pregunta por lo que el relay **puede hacer**. Si
el relay tiene la ruta `/models`, el catálogo sale de ahí. Si no la tiene
(404), la extensión le pide el catálogo al servicio directamente —la misma
llamada que hacía antes de que la ruta existiera— y todo sigue funcionando. Hoy
los números coinciden sólo para no perder de vista qué pieza es cuál; mañana el
relay y la extensión tienen que poder moverse por separado.

### Qué pasó con los comandos que ya no están

De la familia `/free-bridge` ya no se registran los sufijos `-session`,
`-refresh`, `-models`, `-warp` ni `-wire`. Su funcionalidad sigue completa
detrás del menú: el estado y el session id en «Estado del relay», la lista en
«Modelos», el refresh en «Refrescar sesión», y WARP y cable en sus propios
ítems. Cambiar el session id a mano dejó de ser un comando: el relay lo resuelve
solo y «Estado del relay» te dice cuál está usando y de dónde salió.

El relay tampoco exige Bun: si no hay Bun ni binario, `/free-bridge` →
«Instalar / actualizar relay» te ofrece el binario de tu sistema. **Nunca se
descarga nada al arrancar Pi**, y si Bun ya está se sigue usando sin que lo
notes.

### De dónde salen los modelos

Del **servicio**, pero pasando por el **relay**. La extensión le pide el
catálogo al relay (que corre en `127.0.0.1`), y el relay es el único que habla
con `opencode.ai/inference/v1/models`: es quien tiene los headers del servicio
en el formato que el servicio espera, el túnel y la sesión. La extensión se
queda con los modelos cuyo precio es cero: hoy son **12**. No lee ningún archivo
de caché de OpenCode, y eso importa porque ese archivo sólo existe en una
máquina que ya tiene OpenCode instalado —justo lo contrario de la máquina para
la que sirve este puente—.

Una sola puerta hacia el servicio, no dos: si mañana el servicio cambia sus
headers, se arregla en el relay y no hay que perseguir copias.

Y una distinción que el menú respeta: si el catálogo **no se pudo leer**
(servicio caído, 429, túnel abajo) la extensión lo dice así, con el motivo. Eso
no es lo mismo que «el servicio no ofrece modelos gratis», que es una respuesta
válida y distinta. Confundirlas te mandaría a buscar un modelo que falta cuando
el problema real es que nadie pudo preguntar.

De ahí salen dos cosas que vas a notar:

- **No hace falta tener OpenCode abierto, ni instalado, ni haberlo corrido
  nunca.** Los modelos aparecen igual.
- **Nada de reiniciar Pi.** Al terminar de instalar el relay, la extensión
  publica el catálogo en el acto, y Pi lo toma sin relanzar nada. Lo mismo vale
  para «Refrescar sesión».

Un modelo sin precio legible **no** se ofrece. Un precio que no se puede leer
no es un precio cero, y adivinar ahí significaría anunciarte como gratis algo
que te puede costar cuota.

Una aclaración honesta sobre el checksum: el `SHA256SUMS` prueba que lo que
bajaste llegó intacto y es exactamente el archivo que se publicó, **no** que
quien lo publicó fuera confiable.

### Terminal (fuera de Pi)

| Comando | Qué hace | Requiere red |
|---|---|---|
| `node repro.mjs [model-id]` | Dispara un request crudo contra el gate; espera `200 SSE-CHUNK (PASS)`. Sin argumento sondea `mimo-v2.6-flash-free` | sí |
| `node test/smoke.mjs` | Aserciona el registro contra el registry real: provider id, un subconjunto obligatorio de modelos gratis presente, cero fugas de modelos excluidos o pagados, y que cada modelo apunte al relay local | no |
| `PI_FREE_BRIDGE_DRY_RUN=1 pi …` | Imprime origen del catálogo, superficie, api key, session id + origen, modelos aceptados y descartados, y sigue normal (en PowerShell: `$env:PI_FREE_BRIDGE_DRY_RUN=1; pi …`) | no |
| `pi -p --no-session --model oc-sdk-zen/<id> "Reply with exactly: OK"` | Sondeo end-to-end de un modelo a través de Pi | sí |
| `pi list` | Muestra los paquetes instalados (el nuestro aparece con su ruta de instalación) | no |
| `pi --list-models` | Muestra qué va a ofrecer el picker | no |
| `pi install npm:pi-free-bridge` | Reinstala el paquete (hace falta de nuevo si `pi update` lo pisa) | no |
| `pi remove npm:pi-opencode-bridge` | Saca el puente de terceros — ya ejecutado; nunca corran los dos | no |

### Qué comando, cuándo

| Síntoma | Primer movimiento |
|---|---|
| Los modelos gratis devuelven `403` de golpe | `node repro.mjs`. Pasa → problema de session id: mirá «Estado del relay» en `/free-bridge`. Falla → el gate se movió de nuevo: ver [Tripwire tras un cambio del vendor](#tripwire-tras-un-cambio-del-vendor) |
| El menú muestra un solo ítem | Es lo normal antes de instalar el relay: elegí «Instalar / actualizar relay» |
| Falta un modelo en el picker | `/free-bridge-doctor` — repara el scope y dice por qué. Solo si `oc-sdk-zen/*` ya figura ahí: reiniciá Pi, después «Refrescar sesión», y por último «Modelos» en el menú |
| Entradas rotas o inesperadas en el picker | `node test/smoke.mjs` |
| Cambiaste el filtro o la receta de headers | `node test/smoke.mjs` (offline), después `node repro.mjs` (live) |
| Un modelo falla end-to-end pero el gate está sano | `pi -p --no-session --model oc-sdk-zen/<id> "Reply with exactly: OK"` para aislar ese modelo |
| El paquete desaparece después de `pi update` | `pi list`, y después `pi install npm:pi-free-bridge` |

## Entradas de configuración

| Entrada | Efecto |
|---|---|
| `PI_FREE_BRIDGE_SESSION_ID` | Sobreescribe el session id (máxima precedencia) |
| `~/.pi/agent/pi-free-bridge.json` → `sessionId` | Session id persistido |
| `~/.pi/agent/pi-free-bridge.json` → `warpEnabled` | Modo de egress WARP: `off`, `auto` u `on` (por defecto `off`) |
| `PI_FREE_BRIDGE_WARP_MODE` | Pisa el modo de egress WARP (también `off`, `auto`, `on`; máxima precedencia). Mientras exista, el relay **no** lee el `warpEnabled` del config — el modo queda fijado (estático por diseño) |
| `RELAY_WARP_RETRY_AFTER_RECYCLE` | Relay-only: kill switch del reenvío único tras una rotación confirmada. `0` lo desactiva (se entrega el `429` original tal cual); ausente o cualquier otro valor lo mantiene activo. |
| `RELAY_WARP_SWAP` | Relay-only: kill switch del swap apuntado. `0` lo desactiva y deja la rotación dura como único paso; ausente o cualquier otro valor lo mantiene activo. |
| `RELAY_WARP_SWAP_MIN_RETRY_AFTER_MS` | Relay-only: si el `retry-after` del `429` es menor que esto (default `120000`), el relay espera en vez de gastar un enrolamiento. Un swap consume cuota de Cloudflare, que es justo lo escaso cuando el gate ya está devolviendo `1015`. |
| `RELAY_LOG_FILE` | Relay-only: ruta del log de eventos de WARP en JSONL (un objeto por línea: `429` observado, rotación pedida/confirmada/fallida con motivo, reenvío, parking local, entrega final). Sin valor **no escribe nada**. Rota a los 5 MB conservando un `.1`. Nunca registra bodies, cabeceras ni prompts: solo el evento y los contadores que explican la decisión |
| `PI_FREE_BRIDGE_WARP_PROXY` | URL del proxy WARP (por defecto `http://127.0.0.1:8789`) |
| `PI_FREE_BRIDGE_WARP_BIN` | Ruta al binario `warp-minimal` (precedencia sobre `warpBin` en config) |
| `~/.pi/agent/pi-free-bridge.json` → `warpBin` | Ruta al binario; si no hay ninguna y no responde, Pi ofrece descargar e instalar la release oficial (te lo pregunta antes) |
| `~/.pi/agent/pi-free-bridge.json` → `watchdog` | Watchdog de salidas (encendido por defecto): `true`, `false` o `{ "enabled", "intervalSeconds", "model" }`. Si falta, queda encendido; `false` lo apaga |
| `~/.pi/agent/pi-free-bridge.json` → `warpPool` | Regla de reemplazo de salidas parqueadas: `{ "minParkSecondsToReplace", "minUsableExits", "maxReplacesPerTick" }` (defaults 600 / 1 / 2); editable desde el panel |
| `~/.pi/agent/pi-free-bridge.json` → `relayPort` | Puerto del relay (por defecto `8788`) |
| `PI_FREE_BRIDGE_RELAY_PORT` | Pisa el puerto del relay |
| `PI_FREE_BRIDGE_BUN` | Ruta explícita al ejecutable de Bun |
| `PI_FREE_BRIDGE_DRY_RUN=1` | Diagnóstico de arranque |

Forma del archivo de config:

```json
{
  "sessionId": "ses_…",
  "relayPort": 8788,
  "warpEnabled": "off",
  "watchdog": { "enabled": false, "intervalSeconds": 60, "model": "" },
  "warpPool": { "minParkSecondsToReplace": 600, "minUsableExits": 1, "maxReplacesPerTick": 2 }
}
```

Un config malformado o ausente cae en silencio a la cosecha (verificado). La
precedencia completa del session id está en
[Cosecha de session id](#cosecha-de-session-id-híbrida): `PI_FREE_BRIDGE_SESSION_ID`
y `sessionId` del config son los dos primeros pasos, y todo lo demás es cosecha
automática.

## El picker está acotado por `enabledModels`

El selector de modelos de Pi **no** ofrece todo lo que el puente registra: lo acota
la lista `enabledModels` de `~/.pi/agent/settings.json`. Vacía → el picker ofrece todo
lo disponible. Con entradas → el picker ofrece **solo** esas.

Esto explica la contradicción más común: `pi --list-models` muestra los 7 modelos y el
picker no. **Son rutas distintas** — la CLI usa `getAvailable()`, el picker usa el scope
de `enabledModels`.

El puente necesita esa entrada, con **glob** y no ids literales. Se **agrega** a la lista
que ya tenés, no la reemplaza: si copiás este bloque tal cual sobre un `settings.json`
que ya tiene otras entradas, borrás esos modelos del picker.

```jsonc
// ~/.pi/agent/settings.json
"enabledModels": [
  "opencode-go/…",   // lo que ya tengas — no lo toques
  "oc-sdk-zen/*"     // lo único que necesita el puente
]
```

`oc-sdk-zen/*` cubre todos los modelos del momento y también los que agregue
«Refrescar sesión». Con ids literales (`oc-sdk-zen/deepseek-v4.1-flash-free`, …) todo
modelo nuevo queda invisible hasta que edites la lista a mano, y es fácil olvidarse de
alguno: el síntoma es "falta un modelo en el picker" sin ningún error que lo explique.

### El puente repara el scope solo

No hace falta que edites `settings.json` a mano, ni después de un reinstall. En cada
arranque la extensión revisa `enabledModels` y, si le falta `oc-sdk-zen/*`, **se lo
agrega sola**.

El arreglo es append-only e idempotente: nunca borra, nunca reordena, nunca reescribe
una entrada existente y no toca ninguna otra clave del archivo. El insertado es a nivel
de bytes, no un round-trip de JSON — por eso no te reformatea el archivo ni te cambia
los CRLF a LF. Si el glob ya está, no escribe nada.

Si la lista está **ausente o vacía**, tampoco hace nada, y es a propósito: una lista
vacía deja el picker sin scope (muestra todo), así que agregar el glob ahí lo
*achicaría* en vez de arreglarlo. El bug solo existe cuando la lista tiene algo.

⚠️ **Pi resuelve el scope una sola vez, al arrancar, y nunca vuelve a leer
`settings.json`.** Si el arreglo se aplicó, el picker de esa sesión sigue como estaba:
**reiniciá Pi**.

⚠️ Si en `/models` guardás la selección, Pi reescribe la lista con los ids elegidos y
**pierde el glob**. No pasa nada: el próximo arranque lo repone.

Para ver qué está pasando y repararlo a mano cuando quieras:

```
/free-bridge-doctor
```

Diagnostica y repara: lista lo registrado, el session id, los modelos salteados y el
estado del scope. Si no puede escribir, dice exactamente por qué y qué editar a mano.

Comprobar que el scope resuelve (cero `No models match pattern` = todo patrón matcheó):

```bash
pi -p --model oc-sdk-zen/deepseek-v4.1-flash-free "Reply with exactly: OK"
```

## Pruebas

```bash
node --test test/relay.test.mjs  # helpers del relay: <env>, tools, mapeo de URL, cosecha de sesión — offline
node test/gate-tools.mjs  # inyección de `read` a nivel de contexto — offline
node test/smoke.mjs   # filtro y registro contra el relay local — offline
node repro.mjs        # gate vivo — con red
```

`test/relay.test.mjs` cubre las funciones puras de `relay.mjs` sin Bun y sin red,
incluida la cosecha de sesión contra un store temporal (`opencode.db` y
`session_diff/`), sin fixture de SQLite.
`test/gate-tools.mjs` cubre el contrato de tools a nivel de transcript.
`test/smoke.mjs` aserciona el registro contra el registry real: el provider y
todos los modelos apuntan a `http://127.0.0.1:<puerto>/v1`, el provider ya no
declara headers (los pone el relay), y cada modelo declara
`supportsDeveloperRole: false` + `maxTokensField: "max_tokens"` sin perder el
`compat` propio de su familia.

## Tripwire tras un cambio del vendor

`repro.mjs` es el canario. Correlo primero cada vez que los modelos gratis fallen:

```bash
node repro.mjs                      # -> 200 SSE-CHUNK (PASS)
node repro.mjs cat-jam-free         # sondear un modelo puntual
```

Un `403 FreeTierError` del tripwire significa que el gate se movió de nuevo —
re-derivarlo (capturar un request vivo de Pi, bisectar) y actualizar
`HANDOFF.md` §4 **e** `index.ts`. Si el tripwire falla pero el tráfico de Pi anda
bien, casi siempre venció el session id, no el puente.

## Notas

- El provider id `oc-sdk-zen` es load-bearing: `settings.json`,
  `~/.pi/gentle-ai/profiles.json` y `subagents.json` lo referencian.
- El catálogo se pide al relay en cada arranque y en cada «Refrescar sesión»,
  así que un modelo gratis nuevo aparece sin actualizar el paquete; las bajas
  también se propagan. Nada se escribe de vuelta en ningún archivo de OpenCode.
- No se guardan credenciales: el puente se autentica con la literal `public`.

## Apéndice: el relay suelto, sin la extensión

Esto **no instala el puente**: el binario no registra modelos en el selector de Pi
ni crea el menú. Sirve para correr el relay aparte, en otra máquina o adentro de
un contenedor, cuando querés el túnel sin la extensión. Si lo que buscás es el
puente completo, la instalación es la del [`README.md`](../README.md)
(`npm:pi-free-bridge`).

El relay corre solo, como un único ejecutable: **no hay que instalar nada más**
—ni Bun, ni OpenCode, ni Pi—. Trae su runtime adentro y genera su propio session
id cuando no encuentra uno.

### 1. Descargá el archivo de tu sistema

En la página de **Releases** de este repositorio:

| Tu sistema | Archivo |
| --- | --- |
| Windows 64 bits | `relay-windows-x64.exe` |
| Linux 64 bits | `relay-linux-x64` |
| Linux ARM (Raspberry, servidores ARM) | `relay-linux-arm64` |
| macOS con Intel | `relay-darwin-x64` |
| macOS con Apple Silicon (M1 o posterior) | `relay-darwin-arm64` |

Si no sabés qué Mac tenés: menú Apple → *Acerca de esta Mac*. Si dice "Chip
Apple M…" es ARM; si dice "Procesador Intel" es el otro.

### 2. Corrélo

**Windows** — abrí PowerShell en la carpeta donde lo bajaste:

```powershell
Unblock-File .\relay-windows-x64.exe
.\relay-windows-x64.exe
```

`Unblock-File` evita el aviso de "Windows protegió tu PC" con archivos bajados
de internet. Si aun así aparece, *Más información → Ejecutar de todas formas*.

**macOS** — abrí Terminal en la carpeta donde lo bajaste:

```bash
chmod +x relay-darwin-arm64
./relay-darwin-arm64
```

Si macOS lo bloquea por no estar firmado, dos caminos: clic derecho sobre el
archivo → *Abrir* → *Abrir*, o quitarle la cuarentena:

```bash
xattr -d com.apple.quarantine relay-darwin-arm64
```

**Linux**:

```bash
chmod +x relay-linux-x64
./relay-linux-x64
```

### 3. Comprobá que está vivo

En otra terminal:

```bash
curl http://127.0.0.1:8788/health
```

Tiene que devolver un JSON con `"ok":true`. Para cortarlo, `Ctrl+C` en la
terminal donde corre.

### Opciones

Todo tiene un valor por defecto: sin configurar nada, el relay escucha en el
puerto 8788 y apunta al upstream de OpenCode.

| Variable | Para qué | Por defecto |
| --- | --- | --- |
| `PORT` | Puerto donde escucha | `8788` |
| `RELAY_UPSTREAM` | URL del upstream | `https://opencode.ai/inference/v1` |
| `RELAY_WARP_MODE` | `off` / `auto` / `on` (usa el proxy WARP) | `off` |
| `RELAY_WARP_PROXY` | URL del proxy WARP | `http://127.0.0.1:8789` |
| `RELAY_WIRE_MODE` | `v1` / `v2` (set de headers) | `v1` |
| `RELAY_API_KEY` | Credencial enviada al upstream | `public` |
| `RELAY_STDIN_LIFETIME` | `off` mantiene el relay vivo aunque se cierre la entrada estándar (servicios, contenedores, `nohup`) | activo |

Ejemplo, en Linux o macOS:

```bash
PORT=9000 RELAY_WARP_MODE=on ./relay-linux-x64
```

En PowerShell:

```powershell
$env:PORT=9000; $env:RELAY_WARP_MODE="on"; .\relay-windows-x64.exe
```

> Sin proxy WARP la IP local queda expuesta al límite diario del free tier. Si
> el relay responde 429, `RELAY_WARP_MODE=on` cambia la salida.

**Si lo vas a correr como servicio**, en un contenedor o con `nohup`, agregá
`RELAY_STDIN_LIFETIME=off`. Sin eso el relay se apaga solo cuando se cierra su
entrada estándar: esa es la conducta que usa la extensión para no dejar procesos
huérfanos cuando Pi se cae, y en un binario suelto juega en contra.

### Lo que este ejecutable NO hace

No registra los modelos en el selector de Pi: eso lo hace la extensión. El
binario es el relay solo — sirve para correr el puente aparte, en otra máquina,
o adentro de un contenedor.
