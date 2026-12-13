# Multi-host bridge

Make the Pi-only extension host-neutral: one shared relay, one host-neutral core that
starts and supervises it, and a thin adapter per agent host that only registers models
and talks to the relay. First new host: opencode. CPAMC follows later.

Status: T1 in progress. Owner decisions recorded in `## Log`.

## Specs

**S1 — El relay no se duplica ni se reescribe.**
Es el mismo binario o el mismo `relay.mjs` que usa Pi hoy. Ningún host tiene un relay
propio, un fork ni una copia del código.

**S2 — El arranque es idéntico al de Pi.**
Con Bun presente corre con Bun; sin Bun usa el binario compilado; sin ninguno de los
dos, la extensión ofrece instalarlo.

> «que se lebante con bun si existe o exija el binario compilado tal cual como en pi»

**S3 — Una sola instancia compartida por entorno.**
Dentro de un mismo entorno de ejecución, el primer host que arranca levanta el relay y los
demás lo encuentran por health probe en el mismo puerto y lo reutilizan: nunca dos relays
escuchando en el mismo entorno.

Los entornos son independientes y cada uno tiene lo suyo:

| Entorno | Relay | WARP | Registro de IPs |
| --- | --- | --- | --- |
| Host | uno solo, compartido por Pi y opencode | el del host | compartido entre Pi y opencode |
| Contenedor (CPAMC) | uno propio | propio, adentro | propio |

Una versión anterior de S3 decía «una sola instancia» sin acotar el entorno. Se corrige: la
propiedad vale dentro de cada entorno, no entre entornos.

**S13 — CPAMC es autocontenido: relay y WARP dentro del contenedor.**
CPAMC corre en Docker y lleva **su propio relay y su propio WARP** adentro de la imagen.
`installWarpBinary` ya resuelve Linux y se reusa sin escribir código nuevo.

*(Corregido el 13/12 por medición, no por opinión — ver L27.)* No hacen falta
`--cap-add NET_ADMIN` ni `/dev/net/tun`: `warp-minimal` es un cliente masque de espacio de
usuario que escucha en loopback y sirve `/health`, así que dentro de un contenedor corre sin
ningún privilegio. Lo que sí hace falta es un almacén de confianza: `node:24-slim` no trae
ninguno y sin él Go rechaza el certificado de Cloudflare y el pool nunca se llena.

Consecuencias obligatorias:

1. **El contenedor usa un volumen propio, nunca el `~/.free-bridge` del host.** Montar el
directorio del host haría que dos relays distintos compartan config y ledger, resucitando la
confusión que S10 elimina.
2. **El puntero de S10 aplica por entorno**, sin cambios: dentro del contenedor hay un solo
`~/.free-bridge/config.json` y una sola migración posible. Como el contenedor es una
instalación nueva, su bootstrap resuelve a nuevo y no migra nunca.
3. **CPAMC no necesita cruzar red ni montar archivos del host.** Relay y WARP están en el
mismo contenedor: `127.0.0.1:8788` y `127.0.0.1:8789` funcionan tal como en el host.
4. **Lo que pide es lo mismo que Pi:** estado (`GET /health`) y reciclar (`POST /warp/recycle`),
que ya existe. El catálogo necesita además un alias `GET /v1/models`, porque hoy el relay sólo
atiende `GET /models` y un `GET /v1/models` cae en 404 (`relay.mjs:4777,4790`).
5. **Instalar o actualizar binarios no se expone por HTTP.** Siguen siendo acciones locales
en el host; en el contenedor se resuelven construyendo la imagen.

**S14 — El adaptador no asume contenedor: funciona también instalado sin Docker.**
Es el mismo código en los dos modos. Lo único que cambia es el entorno que ve y el `stateDir`
que resuelve el puntero de S10:

| Modo | CPAMC corre | Relay que usa | Registro de IPs |
| --- | --- | --- | --- |
| Nativo | en el host | el compartido de Pi y opencode | el mismo |
| Contenedor | en Docker | el propio de adentro (S13) | propio |

En los dos casos el adaptador hace lo mismo: (a) asegura que el relay del entorno esté
corriendo, usando el core; (b) registra los modelos en la config de CPAMC apuntando a
`127.0.0.1:8788`; (c) dispara recycle y muestra estado por HTTP. En modo nativo además puede
instalar y actualizar binarios localmente, como Pi.

**Docker es empaquetado, no requisito: T4 tiene que funcionar sin T5.**

**S15 — La migración copia, cambia el puntero y no toca el relay que está corriendo.**

> «copiar y escribir la neva ruta en el archivo asi en la nueva corrida todos toman la nueva ruta»
**S16 — El menú de CPAMC es un plugin nativo, con sólo las acciones del puente.**
El dueño eligió (L36) un plugin Go `c-shared` que aporta una entrada en el Management Center de CPAMC.
Alcance cerrado: estado del relay, reciclar WARP, modo de WARP y diagnóstico. **No** instala ni actualiza
binarios —en el contenedor el binario es la imagen— ni expone rutas desde el host. El plugin habla con el
relay del contenedor por HTTP en `127.0.0.1:8788` y con nada más. Como corre dentro del proceso, un pánico
suyo se lleva CPAMC: eso se documenta, no se esconde.


1. **Copiar, no mover.** `~/.pi/agent/pi-free-bridge/` se copia al `stateDir` nuevo. El layout
viejo queda intacto: es la red de seguridad.
2. **Copiar con el relay de pie es seguro** porque el proceso conserva su inodo. Lo que nunca se
hace es mover ni reemplazar en el lugar el binario que un proceso está ejecutando.
3. **Después de copiar, se escribe el puntero** con el `stateDir` nuevo, por rename atómico, bajo
el lock. Ese orden importa: si la copia falla, el puntero no se escribe y nada cambia.
4. **El relay no se detiene ni se reinicia en ese momento.** La corrida siguiente ya arranca
desde la ruta nueva, que es lo que el owner pidió: en la nueva corrida todos toman la ruta nueva.
5. **Mientras el relay siga corriendo desde la ruta vieja, la config viva es la vieja.** La
extensión escribe en la ruta que usa el relay que corre, no en la del puntero. Cuando el relay se
reinicie, pasa sola a la nueva. Así no hay doble escritura y tampoco divergencia.
6. **El registro de IPs quemadas puede quedar ilegible al copiarlo** si el relay lo está
escribiendo. Si la copia no parsea, se descarta y el lado nuevo arranca con el registro vacío. Es
una caché de heuristicas, no un dato que no se pueda reconstruir.
7. **Si la copia se corta a la mitad, el puntero no se escribe** y se reintenta en la corrida
siguiente. El layout viejo sigue siendo el que funciona.
8. **El layout viejo no se borra nunca en la corrida de la migración.**

**S4 — La extensión de cada host hace exactamente dos cosas.**

> «la extension solo seria para registrar los modelos en la plataforma y manejar o comunicarse con el relay , lo mismo que en pi»

Es decir: (a) registrar los modelos en la plataforma del host; (b) manejar o comunicarse
con el relay. Nada más.

**S5 — Hosts objetivo.**
Pi (ya existe, y su comportamiento visible no cambia) y opencode. Codex queda
explícitamente fuera. CPAMC queda pendiente y se decide después de opencode.

> «no quiero codex, quiero opencode»

**S6 — Estado compartido en `~/.free-bridge/`, sólo para instalaciones nuevas.**
Layout: `config.json`, `bin/`, `run/`. Una instalación nueva escribe ahí. Un usuario que
ya tiene el puente instalado NO se muda.

**S7 — Retrocompatibilidad de lectura y migración en la actualización de la extensión de Pi.**
Mientras exista el layout viejo, se lee. Al actualizarse y arrancar la extensión de **Pi** —dueña
legítima de esos datos, porque de ahí salieron— ésta migra una sola vez a `~/.free-bridge/`.
Después, todo queda estándar y el respaldo deja de aplicarse. Quien actualiza no vuelve a
bajar el binario, no deja 110 MB huérfanos y no aparecen dos relays peleando por el puerto.

**S10 — La ubicación se lee, nunca se deduce.**
El riesgo a eliminar: que una extensión crea que la otra usa el layout viejo o el nuevo por
error. Con heurísticas por proceso eso no se evita, porque dos procesos pueden dar respuestas
distintas en el mismo instante.

Reglas:

1. El puntero vive **siempre** en `~/.free-bridge/config.json` y nunca se mueve.
2. Ese puntero declara `stateDir` (viejo o nuevo) y opcionalmente la ruta legacy. Ninguna
extensión deduce la ubicación por su cuenta: la lee. Todas leen el mismo archivo.
3. Leer el puntero no requiere lock (el rename es atómico). **Escribirlo siempre toma el lock.**
4. La migración sólo procede con el relay detenido. Si está corriendo desde el layout viejo,
se suelta el lock y se difiere al próximo arranque. Nunca se le saca el archivo de abajo a
un proceso en ejecución.
5. Orden obligatorio: copiar → verificar (checksums del binario, config parseable) → escribir
el nuevo config al lado → `rename` atómico. Antes del rename todos ven el viejo, después
todos ven el nuevo; no existe un estado intermedio visible.
6. El layout viejo **no se borra** en la misma corrida. Queda como resto; se retira después
o por menú.
7. Una migración interrumpida se rehace entera en la próxima corrida, sin duplicar y sin
perder nada.
8. El único momento en que se deduce algo es cuando el puntero no existe todavía (primera
instalación), y ocurre una sola vez bajo lock. **La ubicación la manda el directorio, no el
JSON:**
   - paso 1, ¿existe `~/.pi/agent/pi-free-bridge/` (el directorio)? sí → `stateDir` = viejo;
     no → `stateDir` = `~/.free-bridge`.
   - paso 2, ¿existe `~/.pi/agent/pi-free-bridge.json` (la config)? sí → leerlo;
     si declara `relayBin`, respetar esa ruta; si no declara ninguna ruta, no es un error y
     no cambia nada: la ubicación ya la dio el directorio, y sólo se toma el wire mode.
     no → config por defecto y el binario se resuelve dentro del directorio.
   - paso 3, escribir el puntero con el `stateDir` del paso 1 y la config del paso 2.

   `stateDir` y `relayBin` son campos distintos y nunca se pisan: el primero es ubicación del
   layout, el segundo es la ruta del ejecutable. Los cinco casos posibles:

   | Directorio | JSON | Qué pasó | `stateDir` |
   | --- | --- | --- | --- |
   | sí | sí, con `relayBin` | instalación vieja normal | viejo |
   | sí | sí, sin ruta | Pi no se actualizó; el JSON es anterior a la carpeta neutra | viejo |
   | sí | no | config perdida, estado presente | viejo, config por defecto |
   | no | sí, con `relayBin` | config huérfana, directorio borrado | nuevo, conservando `relayBin` |
   | no | no | instalación nueva | nuevo |
9. Ninguna corrida puede terminar con el usuario sin relay. Si algo no verifica, se aborta y
se sigue con el layout viejo como si nada.
10. Si alguien instala sólo un host nuevo y nunca actualiza la extensión de Pi, el layout
viejo permanece y el respaldo lo cubre: funciona, pero «todo estándar» no llega para ese
caso.
11. Un puntero existente **manda siempre**, incluso si el layout al que apunta no está: se
obedece y se recrea vacío en esa ubicación. **Nunca se cae al otro layout**, porque eso
reintroduce la ambigüedad que S10 elimina. Si el puntero existe pero no parsea, se trata
como ausente y se hace bootstrap bajo lock.
12. Una vez escrito el puntero, la pregunta «¿existe el layout viejo?» deja de existir como
rama en el código. No se evalúa ni se ignora: no está. Esa es la propiedad que impide que
dos procesos discrepen.

> «podemos tener retrocompatibilidad con la ruta asi si alguien actualiza no cambia nada»

**S8 — Ningún cambio puede matar el relay en uso.**
El owner y el agente que lo asiste corren sobre estos modelos. Ningún test, script o
comando de verificación puede tocar el relay vivo ni los puertos 8788/8789. El guard de
`test/relay.test.mjs` es la garantía y no se debilita.

> «psi matas el proceso debes arrancarlo nuevamente porque tu usas esos modelos»

**S9 — Dónde vive el `relay.mjs` cuando corre con Bun.**
El paquete npm trae su copia: es la carga útil y sigue viajando adentro. En la máquina, la
copia que se ejecuta vive en `~/.free-bridge/relay.mjs`, una sola para todos los hosts. La
extensión la materializa al arrancar: si no existe, la copia desde el paquete; si existe y
la del paquete es más nueva, la reemplaza con escritura atómica; si es igual o más nueva, no
la toca. Nunca se sobrescribe el archivo que un proceso está ejecutando: se escribe al lado,
se cambia el nombre atómicamente y el proceso se reinicia sólo cuando no hay nada corriendo.
**No se usa `postinstall`**: depende de que los lifecycle scripts estén habilitados, no
coordina dos instalaciones simultáneas y no puede aplicar «gana el más nuevo».

**S11 — Endurecimiento obligatorio del puntero y de la migración.**

Los siguientes puntos no son higiene opcional: cada uno es una forma concreta de quedar sin
relay o con dos relays.

1. **Lock explícito**: creación exclusiva (`O_EXCL`), con el PID adentro, y staleness: si el
PID ya no vive, se rompe el lock y se sigue. Un lock huérfano sin staleness bloquea todo
para siempre.
2. **Double-checked locking**: después de tomar el lock se **relee el puntero**; si ya
existe, se obedece y se suelta. Sin esto, dos procesos que vieron «no hay puntero» escriben
los dos y el segundo pisa al primero.
3. **La migración y el arranque del relay comparten el lock**: un relay no puede nacer en el
layout viejo durante una migración.
4. **El ledger de cuotas por IP es estado vivo**: lo escribe el relay mientras corre
(`relay.mjs:2005-2416`). Por eso la migración exige el relay detenido: no es precaución, es
que otro proceso está escribiendo ese archivo. Perderlo significa volver a comerse 429 en
las mismas IPs.
5. **`rename` con retry y backoff**: en Windows puede fallar si el destino está abierto, y
un antivirus lo abre sin preguntar. Un solo intento no alcanza.
6. **Copiar a `~/.free-bridge.tmp/` y renombrar el directorio entero.** Nunca copiar en el
lugar: una copia cortada a la mitad deja un directorio a medias.
7. **Verificar que el relay arranca en la ubicación nueva**; si no, revertir el flip (los dos
son atómicos) y quedarse en el viejo. Verificar los archivos no prueba que funcionen.
8. **El puntero lleva `version`.** Sin campo de versión el formato no puede evolucionar.
9. **Un solo archivo: el puntero ES la config** (`version`, `stateDir`, `relayBin`, wire
mode). `~/.pi/agent/pi-free-bridge.json` se lee **sólo en el bootstrap** y nunca se pisa.
Dos archivos de config son dos verdades.
10. **Canonicalizar `stateDir`**: `~` expandido, ruta absoluta, symlinks resueltos.
11. **`doctor` informa**: ruta del puntero, `stateDir`, modo (viejo/nuevo) y si hay migración
pendiente. Sin eso el diagnóstico es adivinanza.
12. **Que exista `~/.free-bridge/` no es evidencia de migración: sólo lo es
`config.json`.** T1c ya materializa `relay.mjs` en `~/.free-bridge/` al arrancar, así que ese
directorio puede existir con el layout viejo todavía sin migrar. Si el bootstrap dedujera por
la existencia del directorio, daría la migración por hecha y perdería el estado de
`~/.pi/agent/pi-free-bridge/`. La única señal es el puntero; el contenido del directorio no
se interpreta nunca como decisión.

**S12 — Sólo la extensión de Pi migra.**
Son dos operaciones distintas y no se mezclan:

- **Bootstrap** — crear el puntero si no existe. No mueve nada, es idempotente y lo puede
hacer cualquier extensión, una vez, bajo lock.
- **Migración** — mover el layout viejo al canónico. **Sólo la extensión de Pi.** Ninguna
otra, nunca.

Razón: Pi escribió ese layout y es la única que conoce su formato, sabe qué archivos debería
haber y puede verificar que la copia quedó completa. Una extensión no puede validar lo que
no escribió.

Consecuencia: opencode y CPAMC leen el puntero, lo obedecen y, si falta, hacen bootstrap.
No tienen código de migración, así que no pueden dejar la máquina a medias.

## Tasks

| ID | Qué | Specs | Ruta | Commit |
| --- | --- | --- | --- | --- |
| T0 | Línea base registrada: 449/449 en `relay.test.mjs`, `gate-tools.mjs` y `settings.mjs` en verde. | S8 | parent | — |
| T1a | Andamio de `core/` en `.mjs` puro + ciclo de vida del relay (con su estado), health y catálogo, **más la clausura exacta que esas funciones necesitan** (camino de arranque de WARP y `resolveRelayCommand`). El resto de WARP queda para T1b y el resto del swap para T1c. Rutas sin cambios. | S1, S2, S3, S4 | writer | hecho — `a3176eb`. `index.ts` 5.280 → 88 nombres de superficie intactos, 449 + 19 tests. |
| T1b | **WARP** (el proxy de IPs limpias, con su propio binario `warp`) pasa a `core/`: stop, update, install, recycle y reporte de tráfico. El arranque ya se fué en T1a. Mueve **código**, no archivos. | S1, S4 | writer | hecho — `a3176eb`. `core/warp.mjs` + `core/download.mjs`; `index.ts` 4.018 → 2.812. 449 + 19 + 24 tests. Verificado: 181 nombres de HEAD ninguno perdido, 68 imports de `core/` todos resuelven. |
| T1c | **El relay**: descarga, checksums y swap versionado del binario pasan a `core/`, y se materializa `relay.mjs` en la carpeta compartida al arrancar (sin `postinstall`). Mueve **código**, no archivos. | S1, S4, S9 | writer | hecho — `core/relay-install.mjs` (727 líneas) + 16 tests nuevos. `index.ts` 2.812 → 2.311. Verificado: 449 + 19 + 24 + 16, 181 nombres de 0.7.5 ninguno perdido, 79 imports resueltos. El spawn del relay **sigue** usando el script del paquete: repuntarlo es T2. |
| T2a | **El puntero** en `core/state.mjs`: leer `~/.free-bridge/config.json` sin lock (rename atómico), escribir siempre bajo lock `O_EXCL` con PID y detección de lock viejo, doble verificación después del lock, canonicalizar `stateDir`, deducción de bootstrap **una sola vez**, puntero ilegible = ausente, puntero existente gana siempre. Informe de `doctor`. **No mueve archivos.** | S6, S7, S10, S11 | writer | hecho — `core/state.mjs` (605 líneas) + 21 tests. `index.ts` 2.311 → 2.367. Verificado: 449 + 19 + 24 + 16 + 21, 181 nombres de 0.7.5 ninguno perdido. En la máquina del owner creó `~/.free-bridge/config.json` con `stateDir` = layout viejo y `version: 1`: no movió nada. |
| T2b1 | **La copia del estado**, como módulo `core/migrate.mjs` y con tests, **sin cablear al arranque**. Copia `stateDir` → `stateDir` nuevo verificando el resultado, tolera un registro de IPs cortado, no borra nada, y se puede reintentar. Cero riesgo vivo: nadie la llama todavía. | S15 | writer | hecho — 512 líneas + 10 tests. 450 + 19 + 24 + 16 + 21 + 10, `index.ts` sin tocar, 181 nombres de 0.7.5 ninguno perdido. |
| T2b2 | **Todo sigue al puntero, sin cambiar nada observable**: la ruta de la config se deriva del puntero (`stateDir` legacy → el JSON viejo, por compatibilidad S7; `stateDir` canónico → `<stateDir>/config.json`) y `RELAY_SCRIPT` resuelve a `<stateDir>/relay.mjs` si existe, si no al del paquete. Hoy el puntero dice legacy, así que el comportamiento no cambia: es lo que hace que T2b3 sea un solo interruptor. | S7, S15, L19 | writer | hecho — 450 + 22 + 24 + 16 + 25 + 10. Prueba de cero cambio contra el HOME real: config `~/.pi/agent/pi-free-bridge.json` y script del paquete, los dos idénticos a antes. |
| T2b3 | **Encender la migración**, al arrancar y sólo si hay migración pendiente. Cuatro obligaciones: (a) copiar con `copyStateLayout`; (b) copiar aparte el ledger hermano `~/.pi/agent/pi-free-bridge-quota.json`, que la copia del directorio no ve (L22); (c) reescribir `relayBin` y `warpBin` a las rutas nuevas **sólo después** de una copia verificada, o el layout viejo queda cargando para siempre; (d) escribir con `patchPointerConfig`, no con el escritor genérico, o se borran `version` y `stateDir` (L23). Sin borrar nada, sin tocar el relay. | S15, L22, L23 | writer | hecho — `core/state.mjs` (`repointStateDir`), `core/migrate.mjs` (`migrateLegacyState`), `index.ts` (arranque) y los tres resolvedores de directorio. 451 + 103 tests + gate + settings. Dos blockers de la verificación independiente cerrados: `fetchRelayHealth` ya no descarta `quotaLedger` (S15.5), e `index.ts` ya no hardcodea los directorios legacy (S7). |
| T3 | Paquete `packages/opencode/`: adaptador que registra modelos con `ctx.provider.transform` y maneja el relay. **No incluye código de migración.** | S3, S4, S5, S8, S12 | writer | hecho — 14 tests en `packages/opencode/test/`. Sin subagentes (proveedor caído): verificado inline 451 + 103 + 14. |
| T4 | Paquete `packages/cpamc/`: adaptador de CPAMC. Registra los modelos en CPAMC por config, dispara recycle y muestra estado por HTTP. Funciona nativo y en contenedor sin cambiar de código. Sin plugin nativo. | S4, S5, S13, S14 | writer | hecho — 13 tests en `packages/cpamc/test/`. Verificado inline: 451 + 103 + 14 + 13. |

| T5 | Empaquetado opcional: imagen Docker de CPAMC con el relay y WARP adentro, volumen propio para el estado y arranque del relay al levantar. Sin `NET_ADMIN` ni `/dev/net/tun` (L27). | S13 | writer | hecho — imagen construida y corrida: relay + WARP + CPAMC sirviendo `/v1/models` con WARP 2/2. 24 tests. Publicar la imagen queda a decisión del dueño. |
| T6 | Alias `GET /v1/models` en el relay, para que los clientes OpenAI-compatible encuentren el catálogo. | S13 | inline | hecho — 450/450. `GET /v1/models` cae en la misma rama que `/models`; el test fija que las dos rutas responden el mismo catálogo. |
| T7 | Modelo de acciones compartido: estado, reciclar WARP, modo, diagnóstico; sin sockets, y con los avisos tal como los da el relay. | S4, L33, L34, L35 | inline | hecho — `core/menu.mjs` + 11 tests. Core 120/120. |
| T8 | opencode: parte TUI del plugin, con menú real (`ui.dialog.select`), `/relay` y entrada en paleta, sobre `core/menu.mjs`. | S4, L34 | writer | d3ebe67 |
| T9 | CPAMC: plugin Go `c-shared` con entrada de menú en el Management Center (estado, reciclar WARP, modo, diagnóstico) sobre `core/menu.mjs`. | S16, L35, L36 | writer | pendiente |
| T10a | Consola de operador: la dirección `02-consola-operador.html` servida por el propio relay (`core/panel.mjs` + una rama de ruta en `relay.mjs`), con estado medido y dos acciones reales: escribir el modo y reciclar WARP. | S17, L39 | inline | hecho (0e92996, 6e70e9a) |
| T10b | Lo que la consola todavía no hace: reiniciar los servicios desde el navegador (el relay no puede reiniciarse a sí mismo) y alcanzarla en el contenedor, donde el `127.0.0.1` del relay es el de adentro. | S17 | diseño → writer | pendiente |


### Cobertura: por qué T1 se parte y qué se puede probar

La suite actual **no cubre el código que T1 mueve**: `relay.test.mjs` y `gate-tools.mjs`
prueban `relay.mjs`, que no se toca; `settings.mjs` prueba `enabledModels`, que se queda en
`index.ts`. Ninguna de las ~40 funciones a extraer tiene test. Un verde de 449 no prueba
que el arranque del relay siga funcionando.

Por eso el core sale como `.mjs` puro (sólo builtins de Node): Node puede importarlo, y
cada slice agrega un test que importa el módulo y ejercita la función movida contra estado
aislado (`HOME` y `TMPDIR` en un `mktemp -d`, puertos efímeros, nunca 8788/8789). El
criterio de aceptación de cada slice es: **la suite sigue en 449 verdes más los tests
nuevos, y `index.ts` no cambia de comportamiento**.

### T1 en detalle

Se mueve a `core/`, sin importar nada de Pi (sólo builtins de Node):

- ciclo de vida del relay: `relayEnv:692`, `startRelay:745`, `adoptOrReleaseStaleRelay:820`,
  `identifyAndKillPortOwner:844`, `relayKey:899`, `ensureRelay:903`, `stopRelay:978`,
  `isPidAlive:1001`, `stopRelayByHealthPid:1017`
- diagnóstico y catálogo: `describeRelay:1043`, `fetchRelayHealth:1070`,
  `parseRelayCatalog:1144`, `fetchRelayCatalog:1176`, `freeFromUpstreamPayload:1209`
- WARP completo: `parseListen:1540` … `ensureWarpWithDeps:2776`
- descarga y swap del binario: `formatDownloadProgress:2907`, `swapRelayBinary:3356`,
  `parseChecksums:3549`, `verifyRelayChecksum:3577`, `resolveRelayCommand:3797`,
  `migrateRelayBinConfig:3834`
- gate puro: `resolveToolNames:1388`

Se queda en `index.ts` (atado a Pi):

- `pi.registerProvider` (`:4295`), `gateStreamSimple` (`:1474`) y su import de
  `@earendil-works/pi-ai/compat` (`:1441`)
- menús y `ctx.ui.*` (`:4138`, `:4180`, `:5102`, `:5199-5216`)
- reparación de `enabledModels` (`SETTINGS_PATH:46`, `repairEnabledModels:242`)
- `buildPiModels:1266`, que traduce al shape de `ProviderConfig`

**Criterio de aceptación de T1: la suite completa en verde, con el mismo conteo que la
línea base, y sin cambio de comportamiento visible en Pi.**

## Log

**L1** — «quiero expandir esta extension, quieor una extension para codex u otra para cpamc osea las funciones que tiene solo la extension que son para comunicarse conel relay tenerlas en cada extension»

**L2** — «no quiero codex, quiero opencode, es contraintuitivo pero con la extension se usa el warp pero directo no»

Corrección del owner sobre L1: Codex queda descartado. opencode entra. La razón de fondo:
opencode ya tiene modelos gratis, pero yendo directo no hay WARP, y sin WARP no hay IPs
limpias que rotar, así que se choca con el límite del free tier. Con el relay sí hay WARP
y cuenta de IPs quemadas por 429.

**L3** — «psi matas el proceso debes arrancarlo nuevamente porque tu usas esos modelos»

Restricción operativa: el agente corre sobre estos modelos. Matar el relay sin levantarlo
en el mismo movimiento deja al owner y al agente sin motor.

**L4** — «la idea es que el relay sea el mismo, que se lebante con bun si existe o exija el binario compilado tal cual como en pi , la extension solo seria para registrar los modelos en la plataforma y manejar o comunicarse con el relay , lo mismo que en pi»

Decisión de arquitectura: relay único y compartido; core neutral dueño del arranque; el
adaptador sólo registra modelos y maneja el relay.

**L5** — Decisión del owner sobre la ubicación del estado: `~/.free-bridge/`, con
`config.json`, `bin/` y `run/`.

**L6** — «pero podemos tener retrocompatibilidad con la ruta asi si alguien actualiza no cambia nada, crees uqe es necesario?»

Decisión: sí a la compatibilidad de lectura; no a la migración automática. La carpeta
nueva es sólo para instalaciones nuevas. Mudanza manual, si se quiere, como fila de menú
más adelante.

**L7** — Evidencia, no decisión. Verificado contra la instalación real `@opencode/plugin@2.0.4`
(no el cache 2.3.0 de `.git/cache/opencode/`): `Plugin { id, setup(ctx) }`,
`ProviderEditor.add({info, models})`, `ProviderEditor.models.set/update/remove`,
`ProviderDomain { transform, reload }`, y `Context` con `provider`, `model`, `session`,
`storage`, `tool`, `command`, `shell`. La tool de lectura de opencode se llama exactamente
`read` (`packages/core/src/tool/plugin/read.ts:22`), que es la que el gate inspecciona.
opencode nombra su tool de shell `shell`, no `bash`; es irrelevante para el gate.

**L8** — Hallazgo del worker en el primer intento de T1a, y decisión tomada.

`relayEnv`, `startRelay` y `ensureRelay` no se pueden mover solos: llaman a
`resolveWarpTarget:1602`, `ensureWarp:2837` (todo el camino de arranque de WARP) y
`resolveRelayCommand:3797` (del bloque del binario). Un `.mjs` no puede importar de `index.ts`.
Y `relayState`/`relayPending`/`relayWarpProxy` (`index.ts:491-494`) son estado compartido
entre arranque, parada y descripción: mover la parada y dejar el arranque produce dos
variables independientes y el menú ya no puede matar el proceso que levantó.

Decisión: T1a se define **por clausura**, no por lista. Mueve el ciclo de vida completo con
su estado más exactamente lo que esas funciones referencian, incluidos el camino de arranque
de WARP y `resolveRelayCommand`. El resto de WARP (stop, update, install, swap, recycle,
menús) queda en `index.ts` para T1b, y el resto de descarga y swap para T1c. Se descarta
partir T1a por función: mover de más es más seguro que mover de menos, porque un módulo o
carga o no carga, mientras que un estado partido falla en silencio.

**L9** — «si asi me cierra - El paquete lo trae (como hoy). - La carpeta compartida lo tiene (nuevo). - La extensión lo copia al arrancar (el mecanismo). - postinstall: no (frágil y descoordinado).»

Confirmación del owner. Queda como S9. Motivos para descartar `postinstall`: depende de que
los lifecycle scripts estén habilitados (mucha gente instala con `--ignore-scripts`), no
coordina dos instalaciones simultáneas que escriben el mismo archivo, no puede aplicar
«gana el más nuevo» porque sólo ve su propia versión, y este paquete no se instala con
`npm install` a secas sino con `pi install`/`gentle-shell install`, donde correr lifecycle
scripts no está garantizado.

**L10** — «entonces tenemos el falback si alguien instala otra extension para compatibilidad pero cuando actualicen la extension de pi ahi se migra y despues queda todo estandar, me entiendes?»

Cambio de requisito sobre S7: el respaldo de lectura es **transitorio**, no permanente. La
migración la dispara la actualización de la extensión de Pi, que es la dueña legítima de los
datos del layout viejo. Después de migrar, todo queda estándar. Esto reemplaza la decisión
anterior de «sin migración automática», que habría dejado el dual-path para siempre.

**L11** — «si, lo que no se es como no se va a confundir la ligracion, no quiero que una extension entienda que la otra usa la nueva o la vieja por error»

Requisito de corrección: ninguna extensión puede deducir por su cuenta qué layout usa otra.
Se resuelve con S10: un puntero único en `~/.free-bridge/config.json` que declara `stateDir`,
leído por todos y escrito sólo bajo lock con `rename` atómico. Se elimina la heurística por
proceso; el único cálculo ocurre una vez, en el bootstrap con el puntero ausente.

**L12** — Corrección del owner sobre el orden del bootstrap. Cita textual de la corrección
(el resto del mensaje reproducía el árbol que yo había propuesto):

> «al reves, primero verificar ¿Existe ~/.pi/agent/pi-free-bridge/? despues  existe su  .json, si es si leerlo si no dice nada de la ruta significa que no esta actualizado pi asi que usar si existe la ruta usar la ruta, analicemos esto»

Corrección aceptada: el bootstrap va **directorio primero, JSON después**. La distinción que
faltaba: el directorio `~/.pi/agent/pi-free-bridge/` es **el estado** y es la evidencia de
*dónde*; el `~/.pi/agent/pi-free-bridge.json` es **configuración** y dice *cómo*. Un JSON sin
campo de ruta no es un JSON roto: es uno escrito por una versión de Pi anterior a la carpeta
neutra, y en ese caso la ubicación la da el directorio. `stateDir` y `relayBin` son campos
distintos y nunca se pisan. Ver la tabla de cinco casos en S10 regla 8.

**L13** — «pero la idea es que la extension de pi que es la mas vieja sea la que migre»

Requisito: **sólo la extensión de Pi migra.** Queda como S12. La razón es de conocimiento, no
de jerarquía: Pi escribió el layout viejo y es la única que sabe qué debería haber adentro y
puede verificar que la copia quedó completa. Las extensiones de los hosts nuevos sólo leen el
puntero, lo obedecen y, si falta, hacen bootstrap; nunca migran. De ahí sale la separación
entre bootstrap (no destructivo, cualquiera) y migración (sólo Pi), y el endurecimiento
obligatorio de S11.

**L14** — «si quiero cpac y lo que quiero es que en cpamc maneje como pi y se comunique con el relay sabes que en pi se pueden mandar a hacer recile y eso es la idea , cpamc corre en doker»

CPAMC **entra en el plan**, y lo que se busca es paridad de gestión con Pi: estado y reciclar
WARP. Dato nuevo y decisivo: **CPAMC corre en Docker**.

**L15** — Decisión del owner sobre el despliegue: «Relay y WARP los dos dentro del contenedor».

Consecuencias aceptadas: CPAMC es autocontenido (S13). S3 se corrige a *una instancia
compartida por entorno*: host y contenedor son independientes, cada uno con su relay, su WARP
y su registro de IPs. El contenedor usa volumen propio y nunca monta el `~/.free-bridge` del
host. Aparecen T5 (imagen con relay y WARP) y T6 (alias `GET /v1/models`). La decisión anterior
del owner sobre montar `~/.free-bridge:/free-bridge` queda superada: con relay propio adentro,
el volumen es del contenedor, no del host.

**L16** — «osea pero tambien que funcione si todo esta instalado sin doker»

Requisito: CPAMC tiene que funcionar también en instalación nativa, sin Docker. Queda como
S14: el adaptador es el mismo código en los dos modos; cambia sólo el entorno que ve y el
`stateDir` que resuelve el puntero. Nativo → se suma al relay compartido de Pi y opencode.
Contenedor → usa el suyo. Docker es empaquetado, no requisito: T4 debe funcionar sin T5.

**L17** — T1b terminó con el worker sin cuota. El árbol quedó a medio verificar, no roto: los tres
`core/*.mjs` parseaban y 448/449 + 23/24 pasaban. Los dos fallos eran **de los tests, que
apuntaban a archivos fijos**:

1. `test/relay.test.mjs` recorría sólo `index.ts` buscando las dos llamadas a `readDownloadBody`.
   Una de las dos sedes de instalación se mudó a `core/warp.mjs`, así que el barrido ahora lee
   `index.ts` + `core/*.mjs`.
2. `test/core-warp.test.mjs` prohibía la cadena `index.ts` en todo el archivo, y
   `core/download.mjs` la **nombra en un comentario**. Ahora revisa los *specifiers* de import:
   un comentario no acopla nada, un import sí.

Verificación independiente, que el worker no llegó a hacer: de los 181 nombres declarados en
`HEAD:index.ts` no falta ninguno, y los 68 nombres que `index.ts` importa desde `core/` existen
todos. Commits `a3176eb` (extracción) y `73dc76c` (este documento) en `feat/multi-host-bridge`.

**L18** — T1c hecho. `core/relay-install.mjs` (727 líneas) se queda con descarga, checksums,
swap versionado y el guard de instalación; `index.ts` 2.812 → 2.311. Se agregan 16 tests
nuevos (`test/core-relay-install.test.mjs`).

El worker reportó verificado el diferencial, pero lo corrí de nuevo contra `b2c66da` (0.7.5) y no
contra `HEAD`, que ya venía recortado por T1a y T1b: **181 nombres originales, ninguno perdido**.

Hallazgo que el reporte no menciona: **la materialización de S9 ya se ejecutó en la máquina del
owner**. Pi recargó la extensión y `~/.free-bridge/relay.mjs` existe (02:33). No rompió nada —
el relay vivo sigue ejecutando el script del paquete — pero deja `~/.free-bridge/` creado antes
de que exista el puntero. De ahí sale la regla 12 de S10: la existencia del directorio no es
evidencia de migración, sólo `config.json` lo es.

Queda deliberadamente sin hacer en T1c, y pasa a T2: repuntar `RELAY_SCRIPT` al script
compartido. Hoy el archivo se coloca pero no se ejecuta, a propósito, porque cambiar de dónde
se lanza el relay puede tumbarlo y merece hacerse junto con el puntero.

**L19** — T2a hecho: `core/state.mjs` con el puntero, el lock y la deducción de bootstrap.
No movió un archivo. Verificado con los mismos cinco conjuntos (449 + 19 + 24 + 16 + 21) y el
diferencial contra 0.7.5: 181 nombres, ninguno perdido.

**Estado real del owner tras T2a:** `~/.free-bridge/config.json` ya existe (02:54) y declara
`stateDir: ~/.pi/agent/pi-free-bridge` con `version: 1`. Es el estado «migración pendiente»
correcto: dedujo el layout viejo porque existe, copió la config y no tocó nada instalado.

**T2b tiene tres obligaciones nuevas, que salen de T2a:**

1. **Cerrar la doble verdad.** Hoy hay dos archivos con la misma config:
`~/.pi/agent/pi-free-bridge.json` (vivo, lo escribe la extensión) y `~/.free-bridge/config.json`
(la copia que tomó el bootstrap). El puntero dice ser la config, pero los accesores siguen
apuntando al JSON viejo, así que el snapshot queda viejo en cuanto el owner cambie un ajuste
en Pi. Es benigno sólo porque todavía nada autoritativo lee el snapshot. T2b no puede quedar a
medio camino: o el puntero es la config, o no lo es.
2. **No confiar en el snapshot al migrar.** T2b tiene que **releer el JSON viejo en el momento
de migrar**, no usar la copia que guardó el bootstrap, porque la copia puede tener horas.
3. **Decidir cuándo corre la migración de verdad.** S12 dice que la dispara la actualización de
la extensión de Pi. Pero tal cual está, la próxima recarga de Pi movería el estado instalado del
owner y podría tumbar el relay que está usando. Es una decisión del owner, no del agente:
migrar sola al arrancar, o detectar y avisar y migrar sólo con una acción explícita.
---

**L20** — Decisión del owner sobre cuándo migra: «copiar y escribir la neva ruta en el archivo asi
en la nueva corrida todos toman la nueva ruta».

Queda como S15 y **reemplaza** lo que S10, S11 y S12 decían de mover el estado con el relay
detenido. Ahora: copiar al `stateDir` nuevo, escribir el puntero recién cuando la copia terminó,
y no tocar el relay que está corriendo. La corrida siguiente arranca desde la ruta nueva porque el
puntero ya la nombra, y el layout viejo nunca se borra en esa corrida.

Consecuencia que hay que sostener en código: mientras el relay siga corriendo desde la ruta
vieja, la config viva es la vieja. La extensión escribe donde el relay que corre lee, no donde
apunta el puntero. Eso evita la doble escritura y la divergencia al mismo tiempo.

**L21** — T6 hecho inline, porque el worker está sin cuota. `GET /v1/models` ahora entra en la
misma rama que `GET /models` (`relay.mjs:4790`). Antes un cliente OpenAI-compatible que descubría
el catálogo como manda el estándar recibía un 404 y concluía «este servicio no tiene modelos»,
que es un hecho distinto de «el catálogo no se pudo leer». RED observado: 404 real contra un
upstream de prueba; GREEN: 450/450 con el test que fija que las dos rutas dan el mismo catálogo.

**L22** — T2b1 hecho: `core/migrate.mjs` copia el layout de estado sin mover, sin borrar, sin señalar
procesos y sin tocar el puntero. 10 tests, uno por regla de S15.

**Hallazgo que reordena el resto:** el registro de IPs quemadas vive en
`~/.pi/agent/pi-free-bridge-quota.json`, **hermano** del directorio de estado, no adentro. La copia del
directorio no lo ve. Si T2b3 migrara sólo el directorio, el lado nuevo arrancaría con el registro
vacío **siempre**, no sólo cuando la copia sale cortada, y el owner se comería una ráfaga de 429 que
el registro viejo ya sabía evitar. T2b3 tiene que copiarlo aparte.

**T2b2 se separa para que T2b3 sea un solo interruptor.** T2b2 hace que la config y el script del
relay se resuelvan desde el puntero, y como hoy el puntero nombra el layout viejo, no cambia nada
observable. T2b3 es entonces la única corrida que mueve algo, y si sale mal se revierte borrando la
carpeta nueva: el layout viejo sigue intacto.

**L23** — T2b2 hecho: la config y el script del relay se resuelven desde el puntero. Verificado
contra el HOME real que no cambia nada: config `~/.pi/agent/pi-free-bridge.json` y script del
paquete, los dos idénticos a los literales de antes. 450 + 22 + 24 + 16 + 25 + 10 tests.

**Bug latente que T2b3 iba a activar:** en cuanto el puntero nombre el layout canónico,
`<stateDir>/config.json` **es** el archivo del puntero (S10-9: el puntero es la config). Pero
`writeBridgeConfig` fusiona un patch sin `version` ni `stateDir`, así que el primer guardado de
config borraría los dos campos. La corrida siguiente encontraría un puntero sin `stateDir`, lo
trataría como ilegible, caería al layout viejo y la máquina volvería atrás en silencio dejando la
carpeta nueva huérfana. T2b3 tiene que escribir la config con `patchPointerConfig`, no con el
escritor genérico.

**L24** — T2b3 hecho, y la verificación independiente encontró dos blockers reales que el verde de
los tests no veía. Los dos eran de integración, no de la copia:

1. **S15.5 era código muerto.** `fetchRelayHealth` construía un objeto nuevo con once campos y
descartaba `quotaLedger`, así que `adoptedLegacyConfig` nunca se activaba y la extensión escribía
en el puntero canónico mientras el relay adoptado seguía leyendo el JSON viejo. La sonda del
verificador lo reprodujo con un relay falso en un puerto efímero. Cerrado: `quotaLedger.path`
sobrevive al parseo, con su test.
2. **Los directorios de instalación quedaron partidos.** T2b3 movió `installRelayBinary`,
`installWarpBinary`, `warpConfigPath`, `warpInstallPath`, `warpProcessPath`,
`warpInstallRecordPath` y `resolveRelayCommand` a `<stateDir>/{bin,warp}`, pero `index.ts` seguía
pasando `RELAY_INSTALL_DIR` y `WARP_INSTALL_DIR` (los legacy) a `swapRelayBinary`, a
`binaryPresent()` y a `runWarpUpdate`: la descarga aterrizaba en el directorio nuevo y el swap
operaba sobre el viejo, así que la actualización de WARP se negaba a correr contra su propio
binario. Cerrado: los cuatro caminos resuelven por puntero, con un test que prohíbe que los
nombres legacy vuelvan al cuerpo de `index.ts`.

Los dos tests los escribió el verificador como sondas reproducibles y quedaron como regresión.

**Hallazgo no bloqueante para después:** al mover T1a–T1c, `index.ts` perdió 14 alias `export
type` (`WarpTarget`, `SwapDeps`, `RelayCommand`, …). Los valores en runtime están intactos
(87 de 0.7.5, ninguno perdido) y el paquete no publica `main` ni `types` —`pi.extensions` es la
única entrada—, así que nadie puede importarlos hoy. Queda anotado, no arreglado acá: reabrir
T2b3 por higiene de tipos habría inflado el slice.

**L25** — T3 hecho, inline: los subagentes quedaron inutilizables a mitad de camino. Primero el
worker se comió un 429 de cuota, después `gentle-ai-verify` falló con «Model not found» y las dos
exploraciones murieron con `antigravity pool paused after TOS_VIOLATION`. Así que el mapeo de la
API de opencode y la escritura del adaptador los hice yo, con presupuesto de lectura acotado.

**Lo que la API de opencode 2.0.4 realmente dice** (leído de los `.d.ts` instalados en
`~/.config/opencode/node_modules/@opencode/`, no de memoria):

- `@opencode/plugin` exporta `define()` y el contrato es `Plugin { id, setup(ctx) }`. `setup`
  devuelve un `Cleanup`, que es cómo se desregistra al recargar.
- Registrar modelos es `ctx.provider.transform(cb)`. El editor que llega al callback tiene `add`,
  `update`, `remove`, `list`, `get` y `models.set/update/remove`.
- Un provider nuevo se crea con `add({ info, models })`, y las dos piezas se construyen con los
  constructores del schema: `Provider.Info.empty(id)` y `Model.Info.default(providerID, id)`. Eso
  es exactamente lo que hace `models-dev.ts` en opencode, así que no inventamos shapes.
- Para que el host hable con el relay: `provider.package = "@opencode/ai/providers/openai-compatible"`
  y `provider.settings = { baseURL, provider, apiKey }`, más `activation: "enabled"` (un provider
  inactivo se registra pero no se ofrece en sesión).

**El adaptador quedó en tres módulos, y esa separación es la que lo hace testeable:**

| Archivo | Qué hace | Se prueba |
| --- | --- | --- |
| `src/models.mjs` | catálogo del relay → provider + modelos | sí, con un editor falso y un schema falso |
| `src/control.mjs` | asegurar relay, `/health`, `POST /warp/recycle` | sí, con todo inyectado |
| `src/plugin.mjs` | el `define({ id, setup })` que carga opencode | sólo estructural: no se puede importar sin `@opencode/plugin` |

Los tres casos del catálogo son distintos a propósito: `unavailable` (no se pudo leer) **no borra**
lo registrado, porque un 429 no es un catálogo vacío; `empty` (leyó y no hay libres) no inventa un
provider con cero modelos; `applied` deja el editor igual al catálogo, incluido dar de baja un
modelo que el relay dejó de publicar.

**Hueco conocido y anotado:** `plugin.mjs` no tiene test de import, porque `@opencode/plugin` no
está instalado en este repo. Lo cubre un test estructural (que importe `define` del paquete
oficial, que use `ctx.provider.transform`, que declare el id) y el arranque real de opencode, que
es la verificación que falta cuando quieras probarlo en la máquina.

**Pendiente antes de publicar:** cómo viaja este paquete. Hoy `packages/opencode/` importa el core
por ruta relativa (`../../../core/relay.mjs`) y el `files` del paquete raíz ya incluye `packages`,
así que viaja dentro de `pi-free-bridge`. Publicarlo como paquete npm propio exige decidir si el
core sale también como dependencia; es una decisión de entrega, no de código.

**L26** — T4 hecho, y el primer hallazgo fue un «no» útil: **la Management API de CPAMC no está
disponible**. El `secret-key` de `~/cpamc/config.yaml` ya está hasheado en el archivo (CPAMC hashea
en el arranque lo que encuentra en claro), así que `GET /v0/management/config` con esa clave
devuelve 401 igual. Adivinar rutas y cuerpos contra un servicio que el dueño tiene corriendo no es
una opción, así que CPAMC se integra por **configuración**, que es exactamente cómo registra
proveedores: no tiene plugins de modelo.

**El adaptador escribe en `config.yaml`, pero sólo en un bloque suyo.** CPAMC lee un único YAML y no
tiene `include`, así que hay que editar ese archivo. La forma segura de hacerlo, sin meter una
librería de YAML en el camino caliente de la config de un proxy ajeno:

- El bloque va entre dos comentarios marcadores (`# >>> pi-free-bridge managed block` … `# <<<`),
  así que «¿esto es nuestro?» lo responde el archivo, no una heurística.
- Todo lo de afuera se copia byte a byte: comentarios, orden, otros proveedores, `routing`.
  El test lo verifica explícitamente con un proveedor `openrouter` y su `api-key` enmascarada.
- Reaplicar el mismo catálogo no escribe nada (`unchanged`), porque un archivo que el usuario está
  mirando o editando no puede cambiar solo.
- Se escribe con staging + `rename`, así nadie lee medio config.

**Un catálogo que no se pudo leer no borra nada.** Igual que en opencode: `unavailable` o cero
modelos devuelven `undefined` y el adaptador no toca el archivo. Un 429 del relay no es un catálogo
vacío, y escribir un proveedor vacío le sacaría los modelos a alguien cuyo relay apenas tosió.

**S14 se cumple por construcción, no por promesa:** dentro del contenedor el relay también escucha
en `127.0.0.1:8788`, así que la `base-url` es la misma y el código no tiene ninguna rama de entorno.
Hay un test que lo fija en los dos sentidos: ningún archivo del adaptador puede mencionar docker ni
`host.docker.internal`, y la URL es la loopback en ambos modos. T5 sigue siendo empaquetado opcional.

**Refactor que valió la pena en el camino:** «manejar y hablar con el relay» (`/health`,
`/warp/recycle`, arrancar si hace falta) resultó ser host-neutral, así que se movió a
`core/control.mjs` y ahora lo comparten opencode y CPAMC. `packages/opencode/src/control.mjs` quedó
como re-export. Un solo relay, una sola copia del código (S1), y ninguna duplicación entre hosts.

**Estado de verificación:** 13/13 en `packages/cpamc/`, 14/14 en `packages/opencode/`, 103/103 en
core y 451/451 en `test/relay.test.mjs` (dos corridas limpias seguidas; una corrida anterior mostró
un fallo que no se reprodujo y que anoto como flake, no como verde).

**Lo que falta para que esto sea usable de verdad:** nada de esto se probó todavía contra el CPAMC
real del dueño (`127.0.0.1:8317`), porque escribir en su `config.yaml` vivo sin que lo pida sería
exactamente lo que S8 prohíbe. El paso siguiente natural es un dry-run que muestre el bloque que se
escribiría, y que el dueño lo apruebe.

**L27** — T5 empezó como «imagen con `NET_ADMIN` y `/dev/net/tun`» y terminó sin ninguna de las
dos cosas, porque el spike las midió antes de que las escribiéramos en serio. Las dos corridas
que lo probaron, en orden:

1. **`warp-minimal` corre en un contenedor pelado.** Copié el binario del host a `node:24-slim`,
   sin `--privileged`, sin capabilities, sin `/dev/net/tun`. Resultado: escuchó en `127.0.0.1:8789`
   y `/health` contestó `ok:true`. La primera corrida igual falló al llenar el pool:
   `register device: tls: failed to verify certificate: x509: certificate signed by unknown
   authority`. No era la red ni Cloudflare: **`node:24-slim` no trae `/etc/ssl/certs/ca-certificates.crt`**,
   y un binario Go sin almacén de confianza no puede verificar nada.
2. Con el bundle de la imagen de CPAMC copiado y `SSL_CERT_FILE` apuntándolo, el pool se llenó
   entero: `WARP masque tunnel up` y `healthy 2 / 2` con dos exits reales.

De ahí salieron las tres decisiones de la imagen, y las tres están fijadas por test:

- **Sin capabilities y sin devices.** El test lee el Dockerfile sin comentarios y falla si
  aparece `--cap-add`, `NET_ADMIN`, `/dev/net/tun` o `--privileged`.
- **Con bundle de confianza.** Se copia de la imagen de CPAMC (`/etc/ssl/certs/…`), así que no
  hace falta `apt-get` ni red en el build.
- **Con el binario puesto en el build por el instalador del core**, no por una URL a mano:
  `scripts/fetch-warp.mjs` llama a `findWarpAsset`/`installWarpBinary`, que ya bajan el asset del
  release correcto y verifican el sha256 contra `checksums.txt`.

**Tres bugs reales que solo aparecieron al correrlo**, y que ningún test unitario iba a encontrar:

- El relay **moría al arrancar** en el contenedor: lee `PI_FREE_BRIDGE_RELAY_PORT` (no
  `RELAY_PORT`) y, como servicio, necesita `RELAY_STDIN_LIFETIME=off` — si no, el cierre de stdin
  lo mata, que es exactamente lo que quiere cuando corre dentro de Pi y exactamente lo que no
  quiere en un contenedor.
- El adaptador escribía su bloque en un `config.yaml` que **no existía**, y CPAMC se negaba a
  arrancar. Ahora `ensureConfigFile` crea un esqueleto mínimo (versión, puerto, lista vacía) antes
  de todo: un CPAMC degradado es mejor que un contenedor que sale con código 1.
- Ese esqueleto escribía `openai-compatibility: []` (lista de flujo vacía) y el adaptador no la
  reconocía como la misma sección, así que agregaba una segunda y CPAMC rechazaba el archivo por
  «mapping key already defined». Ahora esa forma se convierte en lista de bloque, y hay un test
  que cuenta las apariciones de la clave.

**Verificación final de punta a punta** (contenedor en `-p 18317:8317`, relay sin publicar):
CPAMC sirvió `GET /v1/models` con los modelos libres del relay (`hy4-flash-free`, `iceman-free`,
…, `owned_by: free-bridge`), el relay adentro contestó `/health` con `ok:true` y WARP contestó
`healthy 2 / 2`. Contenedor, volumen y scratch borrados después.

**Dos cosas para decidir, no para arreglar acá:**

- **El relay no se publica.** `-p 18788:8788` no funciona porque el relay escucha en `127.0.0.1`
  adentro del contenedor; escuchar en `0.0.0.0` sería el cambio opuesto al que S3 pide. El ejemplo
  del Dockerfile mapea sólo `8317`, y el comentario dice por qué.
- **El build depende del rate limit anónimo de GitHub** (60 req/h por IP). Por eso
  `WARP_MINIMAL_URL` existe como segundo camino: nombre la versión y verifique igual contra
  `checksums.txt`, en vez de morir porque alguien más gastó la cuota. Un build reproducible del
  todo pediría cachear el binario en una capa, y eso ya es decisión de publicación.

**L28** — Probado contra opencode real (v2.3.2), y encontró un bug que ningún test estructural iba a ver.

**El bug**: `@opencode/plugin` **no exporta `define` en el nivel superior**. Exporta un namespace
`Plugin` (más `Model`, `Provider`, `Agent`, … desde `@opencode/schema`), así que el helper es
`Plugin.define({ id, setup })`. El adaptador hacía `import { define } from "@opencode/plugin"`, que
da `undefined` — el plugin se cargaba y explotaba al construir el default export. Los tests
pasaban porque miraban el texto, no el valor. Ahora hay un test que fija las dos cosas: que se use
`Plugin.define(` y que `define` nunca se importe suelto.

**Cómo se probó, sin tocar tu config**: opencode respeta `OPENCODE_CONFIG_DIR`, así que armé una
config aislada en `/tmp` con `plugins/pi-free-bridge/` apuntando al paquete del repo. Resultado:

- `opencode plugin list` → `pi-free-bridge  local`.
- `opencode models` → los 10 modelos libres del relay vivo, con prefijo `pi-free-bridge/`.
- `opencode run --model pi-free-bridge/big-pickle "Respondé solamente: puente-ok"` → `puente-ok`.

O sea: el relay se reusó (no arrancó un segundo, S3), el catálogo se registró y una request real
llegó al modelo por el puente. Scratch borrado después.

**Dato del entorno que conviene saber**: un plugin de opencode es un **directorio con su
`package.json`**, no un archivo suelto. Los `.ts` que viven en `~/.config/opencode/plugins/` no
aparecen en `opencode plugin list` (sólo aparecen `herdr-opencode` y `plugins/moshi-hooks-tui`, que
son directorios). `packages/opencode/` ya tiene esa forma, así que encaja sin cambios de estructura.
Se le agregó `main` además de `exports`, porque es lo que el cargador mira primero.

**Lo que sigue sin probarse**: la distribución. Hoy el paquete importa el core por ruta relativa y
viaja dentro de `pi-free-bridge`; publicarlo como paquete npm propio exige decidir si el core sale
como dependencia. Es una decisión de entrega.

**L29** — Documentación de los adaptadores, que era el hueco más grande: el README hablaba de los
modelos de OpenCode como *upstream*, no de opencode como *host*, y de CPAMC no decía nada.

Qué quedó escrito, y con qué criterio:

- **README raíz**: una tabla chica que dice qué es cada host y a quién le toca qué. La regla que
  más importa queda explícita ahí: los adaptadores **no instalan ni actualizan binarios**; eso
  sigue viviendo en Pi, que es el único que pregunta antes de tocar el proxy.
- **`packages/opencode/README.md`**: cómo se instala de verdad (directorio con `package.json`, no
  archivo suelto), el `opencode service restart` que casi me olvido, cómo verificar, qué registra, y
  la trampa de `opencode plugin list` que no lo muestra aunque funcione.
- **`packages/cpamc/README.md`**: por qué no usa la Management API (el secreto hasheado), el bloque
  delimitado con sus garantías, uso nativo, imagen Docker, y las dos cosas que el spike midió: sin
  `NET_ADMIN`/`/dev/net/tun`, con bundle de confianza; y por qué el relay no se publica.

Los tres documentos dicen **lo que se midió**, no lo que se esperaba. En particular el de CPAMC
avisa que el adaptador nativo todavía no se probó contra la instalación real del dueño, y que el
bloque se puede imprimir antes de aplicarlo.

Esto cierra T0–T6 y la documentación. Lo que sigue pendiente es **entrega**, no código: el branch
`feat/multi-host-bridge` no está pusheada (14 commits, 11.135 líneas) y hay que decidir cómo
partirla en PRs y si los adaptadores se publican como paquetes npm propios (hoy viajan dentro de
`pi-free-bridge` y el `index.js` instalado apunta al repo).

**L30** — Re-verificación independiente de T2b3, la que había quedado colgada cuando el verificador
se cayó por el modelo. Veredicto: **todas las reglas de S15 cumplidas**, y los dos blockers de L24
confirmados cerrados con evidencia en el árbol de base.

Lo que probó el verificador, por su cuenta y no con los tests del writer:

- **Los dos defectos de L24 están cerrados.** (a) `fetchRelayHealth` conserva `quotaLedger.path`
  (`core/relay.mjs:803+`), así que la detección de «relay legacy adoptado» de S15.5 ya no es código
  muerto: con un relay legacy contestando, la config se escribe en el JSON legacy y el puntero queda
  byte a byte igual. (b) `index.ts:923,1477,1635,1752` usan `resolveRelayInstallDir()`/
  `resolveWarpInstallDir()`; ya no quedan las constantes legacy salvo imports y comentarios. El
  probe que importa: `dirname(resolveRelayCommand().path) === resolveRelayInstallDir()` y lo mismo
  para warp — o sea, el directorio donde se cambia el binario es el mismo del que se lanza.
- **Evidencia RED de los dos arreglos**: contra `1fba442`, `grep quotaLedger` no existe en
  `core/relay.mjs`, y `index.ts` pasaba las constantes legacy en siete lugares. Los defectos eran
  reales, no teóricos.
- **El invariante que más me importaba**: `core/migrate.mjs` importa sólo `node:crypto/fs/path` y
  `./state.mjs`. No puede renombrar en el lugar, ni señalar, ni reiniciar nada. S15.2 y S15.4 no
  dependen de la buena voluntad del código: no hay con qué hacerlo.
- Copy-not-move, puntero último bajo lock, ledger hermano arrastrado, bins reescritos sólo tras
  copia verificada, ledger roto descartado, copia interrumpida reintentada, layout viejo intacto
  después de cada corrida incluida las fallidas: **cumplidas**, cada una con su probe.

**Tests de regresión incorporados**: `test/core-migrate-t2b3.test.mjs`, seis casos que el
verificador escribió y validó en su copia; los corrí en el repo: 6/6. Core 103 → **109**.

**Avisos aceptados, sin corrección en esta ronda** (el verificador concluyó que ninguno causa daño
demostrable; los anoto porque uno es un desvío real respecto de la letra del spec):

1. `writeBridgeConfig` (`core/relay.mjs:111-140`) escribe el archivo del puntero **sin el lock**,
   mientras S10.3 dice que escribirlo siempre lo toma. Probe: con `config.json.lock` tomado por un
   pid vivo, `writeBridgeConfig` devuelve `true` y `patchPointerConfig` devuelve `busy`. El daño no
   es demostrable —relee con `readPointer`, preserva `stateDir`/`version`, el rename es atómico y
   durante una migración escribe en el JSON legacy— pero es una desviación que conviene cerrar
   cuando se toque ese archivo.
2. `WARP_INSTALL_DIR`/`RELAY_INSTALL_DIR` se siguen exportando como literal legacy y `index.ts:100`
   los re-exporta. Después de migrar, esa superficie nombra un directorio viejo. Nada en el repo lo
   lee.
3. Un puntero editado a mano apuntando a un directorio no canónico se clasifica «legacy» y se copia
   *ese* directorio; los datos se preservan y el layout original no se toca.
4. `index.ts:1352` ignora `migrated.copy`/`migrated.ledger`, así que un ledger roto descartado no se
   informa al usuario.

**No verificado**: typecheck/build. `package.json` no tiene scripts ni devDeps, así que no hay nada
que correr; `index.ts` quedó verificado estáticamente más el guard de `relay.test.mjs`.

**Costo**: una corrida de verificador, cero re-trabajo. T2b3 queda cerrado con veredicto por S#.

**L31** — Instalación real en opencode y en CPAMC, pedida para probar. Dos resultados distintos, y el
segundo destapó un límite que la documentación no cubría.

**opencode: funciona, extremo a extremo.** `opencode models` lista los 10 modelos con prefijo y
`opencode run --model pi-free-bridge/flint-v1.1-free "Respondé solamente: opencode-ok-2"` devolvió
`opencode-ok-2`. Antes había fallado con `big-pickle`, pero ese modelo devuelve «Free usage limit
reached» de su upstream: cuota agotada, no un defecto del puente. Lo separé llamando directo al relay
(streaming correcto) y repitiendo con otro modelo.

**CPAMC: el adaptador sí, el enlace no.** El bloque se escribió sobre el `config.yaml` real
(backup previo, +60 líneas, 0 líneas modificadas, primera mitad del archivo con sha256 idéntico), YAML
válido, y tras reiniciar el contenedor CPAMC sirvió los 10 modelos con `owned_by: free-bridge`: el
adaptador y el schema están bien —`api-keys` de primer nivel con `openai-compatibility` adentro, que
es lo que muestra el ejemplo del propio CPAMC en su línea 618, distinto de `access.api-keys`, que son
las claves de entrada—.

Pero **la primera llamada real dio 500**: `dial tcp 127.0.0.1:8788: connect: connection refused`.
CPAMC corre como contenedor (`cli-proxy-api`, `eceasy/cli-proxy-api`), así que `127.0.0.1` adentro es
su propio loopback, no el relay del host. Los modelos quedaban listados y fallando, que es peor que no
tenerlos, así que **restauré el backup y reinicié el contenedor**: CPAMC vuelve a tener 0 modelos del
puente y el relay del dueño sigue intacto (`ok:true`, nunca se tocó).

**Lo que esto significa para S3/S14**: «nativo» quiere decir CPAMC como proceso del host, y ahí
`127.0.0.1:8788` alcanza. Un CPAMC en contenedor es otro entorno y necesita su propio relay adentro —
exactamente el caso que resuelve la imagen de T5, ya medida con WARP 2/2. Conectar el contenedor al
relay del host no es una opción: el relay escucha sólo en loopback a propósito, y cambiarlo obligaría
a reiniciarlo, que S8 prohíbe.

**Queda**: o correr la imagen autocontenida de T5 (con los `auths` y el `config.yaml` del dueño
montados, en su propio puerto), o dejar CPAMC fuera del puente. Decisión del dueño.

**L32** — Caso nativo de CPAMC, probado de verdad. **Funciona.** Y con esto queda cerrado el
`connect: connection refused` de L31.

Método, sin tocar nada del dueño: saqué el binario de la imagen (`docker create` + `docker cp`,
`v8.0.76`, ELF x86-64 dinámico) y lo corrí **como proceso del host**, con `HOME` y `-config` apuntando
a un scratch en `/tmp`, puerto 18317, claves y auths propios, sin un solo archivo del dueño. Nada de
su entorno se movió: `~/.cli-proxy-api` nunca se creó, el contenedor siguió `Up` y el relay intacto.

Resultado:

- Arrancó: `API server started successfully on: :18317`.
- Cargó el bloque: `model registration for auth openai-compatibility:free-bridge` y 10 modelos en
  `/v1/models`, todos con `owned_by: free-bridge`.
- **Respondió a través del relay**: `subq-savant-1.4-free` e `iceman-free` devolvieron
  `cpamc-nativo-ok`.

Un detalle que casi me hace dudar: `flint-v1.1-free` no devolvía nada en `content`. Los chunks crudos
mostraron que ese modelo vuelca todo en `reasoning_content` y con 300 tokens no llegó a responder. Es
comportamiento del modelo, no del puente: los otros dos contestaron en `content`.

**Conclusión para S3/S14**: la distinción no es «nativo vs Docker» sino **dónde vive el proceso
respecto del relay**. CPAMC como proceso del host alcanza `127.0.0.1:8788` y funciona; CPAMC en
contenedor necesita su relay adentro. Las dos cosas están medidas ahora, no supuestas.

**L33** — «ademas opencode no tiene menu, y cepan debe tener las opciones que tiene elmenu en la interfaz de cpamc»

Requirement change. Hasta acá cada adaptador sólo registraba modelos y hablaba con el relay por HTTP
(S4). El dueño pide que las **acciones del menú de Pi** —estado del relay, reciclar WARP, modo de red,
modo de WARP, instalar/actualizar binarios, diagnóstico— sean alcanzables desde opencode (que no tiene
menú propio) y desde la interfaz de CPAMC.

Ninguna de las dos superficies está supuesta: hay que averiguar qué permite cada host antes de elegir.
Queda abierto también si esto contradice S4 tal como está escrito, o si S4 hablaba de no exponer la
instalación de binarios por HTTP y el dueño ahora pide justamente lo contrario para CPAMC. Se resuelve
con evidencia, no por interpretación.

**L34** — Exploración de superficies para la paridad de menú (L33). Hechos, con evidencia en el código.

**opencode sí tiene menú, pero no en la parte de servidor.** El plugin que hoy tenemos corre del lado
servidor (`promise/plugin.d.ts`): ahí no existe ningún `ui`, sólo texto de sesión. La superficie
interactiva está en el **plugin de TUI**, que el mismo directorio puede aportar con un entrypoint
`tui.js` (`plugin/module.ts:151-157`, `packages/tui/src/plugin/context.tsx:96-104`). Ahí sí hay
`ui.dialog.select/confirm/prompt` (menú real con flechas), `ui.toast.show`, `ui.slot` para estado
persistente, `ui.router` para una pantalla propia, y `keymap.layer` con `palette: true` y
`slash: {name, arguments}` — o sea `/relay` en el composer, entrada en `ctrl+p` y tecla propia.

Hay dos mecanismos de slash command: `ctx.command.transform` del lado servidor (3 líneas, pero la
salida es texto en el transcript) y `keymap.layer` del lado TUI (menú de verdad). El patrón exacto a
copiar es un plugin integrado, `feature-plugins/prompt/btw.tsx:24-92`. **No hay** subcomando de CLI
extensible: el árbol de comandos del CLI es estático.

Dos trampas de empaquetado, medidas: el descubrimiento de TUI **sólo acepta directorios** en
`<config>/plugins`, y el entrypoint se resuelve por nombre de archivo convencional (`tui.js` al lado
de `index.js`), no por `exports` del `package.json`.

**CPAMC**: pendiente de la segunda exploración.

**Consecuencia para S4**: S4 decía que cada host hace sólo dos cosas. Exponer estado y acciones no es
registrar modelos, así que S4 se reescribe en la próxima tarea, con este alcance: estado, reciclar
WARP, modo de WARP, modo de cable y diagnóstico sí; **instalar o actualizar binarios, no** — en el
contenedor el binario es la imagen, y en el host instalar sigue siendo trabajo de Pi, que es el único
que pregunta antes de tocar el proxy.

**L35** — Segundo explorador, CPAMC. Y acá la cosa se pone cara: **no existe una forma barata de meter
el menú adentro del panel de CPAMC**.

Lo que encontró, con nombres exactos:

- **`plugins:` carga bibliotecas nativas Go** (`-buildmode=c-shared`, `cliproxy_plugin_init`, protocolo
  JSON por tabla de funciones C). No es un motor de scripts. Está **deshabilitado** en el config del
  dueño (`plugins.enabled: false`) y `~/cpamc/plugins/` está vacío.
- Un plugin **sí** puede aportar entradas al menú del Management Center: `ResourceRoute.Menu` y
  `ManagementRoute.Menu` (`sdk/pluginapi/types.go`), más ajustes vía `ConfigField`. O sea, la paridad
  literal existe… a cambio de escribir y compilar Go para `linux/amd64` contra el SDK v8, y de habilitar
  código en proceso que, según la propia documentación, «no puede impedirse que termine el proceso o
  filtre datos».
- **El panel es un SPA descargado**, no compilado: `panel-github-repository`, servido en
  `/management.html`, y con `disable-auto-update-panel` en false se **re-descarga y sobrescribe** lo que
  se toque. Forkearlo es posible y se degrada solo.
- **El 401 no es un flag**: el middleware compara con bcrypt contra el hash guardado
  (`config.yaml:104` es `$2a$10$…`), así que mandar el valor guardado nunca puede coincidir. Las salidas
  son conocer el texto plano, `MANAGEMENT_PASSWORD`, o `--password` (sólo localhost). Además: 5 fallos
  por IP → 30 minutos de ban.
- **CPAMC no sabe qué es WARP, el relay ni el modo de red.** Ninguna ruta `/v0|/v8/management` los
  expone; viven en el relay. Un plugin tendría que llamar al sidecar igual.
- Instalar binarios ajenos está **fuera** del alcance de CPAMC: sólo gestiona plugins propios
  (`plugin-store/:id/install`).

Recomendación del explorador, que comparto: **plugin fino que sólo es proxy autenticado y aporta la
entrada de menú, y el sidecar como las manos**. Pero el costo real es un componente Go nuevo.

Mientras tanto, lo que ya está hecho y no depende de esta decisión: `core/menu.mjs`, el modelo de
acciones compartido —estado, reciclar WARP, modo, diagnóstico— con 11 tests y sin abrir un socket en
ninguno. Es lo que opencode va a dibujar con diálogos, y lo que un plugin de CPAMC expondría.

**L36** — Decisión del dueño sobre el menú de CPAMC: **plugin Go dentro del panel**. Se le explicó el
costo (componente nuevo, compilar `c-shared` para `linux/amd64`, `plugins.enabled: true`, código nativo en
proceso que puede tumbar el gateway, y seguir el SDK v8 en cada actualización) y el límite de las otras
tres: la página del relay no alcanza el loopback del contenedor; forkear el panel no llega al relay sin un
proxy del lado servidor, o sea sin un plugin igual; y CPAMC nativo deja de ser contenedor.

Queda escrito como **S16** con el alcance cerrado: estado, reciclar WARP, modo y diagnóstico. Instalar
binarios no entra.

**L37** — «en el ocntenedor debe estar abilitado el warp y deben correr por el bridge». Tres defectos
reales, medidos sobre un contenedor de verdad, detrás de un solo síntoma (WARP sano con dos exits, relay en
`warpMode: "off"`, todos los modelos libres saliendo por la dirección del contenedor hasta que la cuota la
dejó parkeada):

1. `FREE_BRIDGE_STATE_DIR` no lo honraba nadie: el entrypoint escribía en el volumen y el relay resolvía
   su estado bajo `/root`. Dos layouts en un contenedor. Ahora el directorio pinneado *es* la raíz.
2. El relay lee `RELAY_WARP_MODE` / `RELAY_CONFIG_PATH`; la traducción desde `PI_FREE_BRIDGE_WARP_MODE`
   la hace el manager de `core/relay.mjs`, y el entrypoint arranca el servidor directo, así que nunca
   ocurría. Además no conocía el binario (`PI_FREE_BRIDGE_WARP_BIN`).
3. Los dos procesos nacían en el mismo segundo y el túnel masque tardaba tres más: el relay sondeaba una
   vez, no veía exit y degradaba para siempre.

Verificado: `warpMode: "auto"`, origen `env`, dos exits usables, y las peticiones saliendo por WARP — el
relay cicló cinco intentos cross-exit y cuatro reciclados antes de un 429 terminal. Ese 429 es cuota
agotada de las IPs de WARP, no cableado. Commits `93f6478` y `34856d6`.

**L38** — T8 cerrado en `d3ebe67`. El menú de opencode existe: `/relay` en el prompt, **Puente** en la paleta,
y las cuatro acciones de `core/menu.mjs` sin reimplementar nada. Ocho tests manejan la secuencia completa con
un runner inyectado, porque un test de node no puede levantar el runtime TUI. Instalado en
`~/.config/opencode/plugins/pi-free-bridge/tui.js` (re-exporta el repo, igual que `index.js`), y verificado
que el punto de entrada resuelve y carga.

Dos intentos previos de delegar esta tarea se colgaron; el segundo, además, intentó arrancar un relay en
8788 y rebotó contra el puerto ocupado. Se hizo inline con la superficie de la API leída del `.d.ts` real,
que es lo que faltaba: contrato verificado en vez de adivinado.

**S17 — Un panel web del puente, servido por el relay.**
El dueño pidió una interfaz web «estilo CPAMC» pero sólo del bridge y del WARP, para ver qué pasa y
configurar desde ahí. Tres direcciones en `design/bridge-web/`: sala de control (rail + tiras, lo más
parecido a CPAMC), consola de operador (todo en una pantalla, sin navegación) y asistente guiado (veredicto
en una frase + pasos, en claro).

Lo que el panel puede hacer, y nada más: leer `/health`, reciclar WARP, cambiar el modo (`off`/`auto`/`on`)
y reiniciar el relay o el WARP. No instala ni actualiza binarios —eso es del host— ni expone nada fuera de
loopback sin una decisión explícita.

Queda abierto, y es decisión del dueño: dónde se sirve para el **contenedor**. Servido por el relay del
host, el navegador llega; servido por el relay del contenedor, no, porque su `127.0.0.1` es el de adentro.
Las salidas son publicar el puerto del panel en el host, o servirlo desde el plugin de CPAMC (T9).

### L39 — La consola de operador, implementada sobre el relay

Handoff de `design/bridge-web/02-consola-operador.html`: el dueño eligió la pantalla única, sin
navegación. Se implementó en el stack real del proyecto, que no tiene framework ni build: el panel es un
string que devuelve un módulo y el relay lo sirve donde ya responde.

`core/panel.mjs` es la unidad con pruebas (11): la barra de instrumentos queda pegada arriba, tres
columnas y el catálogo comparten una pantalla, todo valor que venga de un archivo de configuración se
escapa, la página no carga nada de afuera, un modo fuera de `off|auto|on` se rechaza sin escribir, y una
negativa del relay conserva su texto y su 409. `relay.mjs` sólo suma una rama de ruta y un `loadState`
que lee el estado vivo; si el módulo no está, el relay sigue igual.

Lo que se verificó contra un relay de verdad en 18788 (HOME y estado en `mkdtemp`, WARP simulado en
18789; el 8788 y el 8789 del dueño no se tocaron): `/panel` 200 con 12.367 bytes, `/panel/state` con
puerto, versión, modo, origen, exits y 11 modelos, modo inválido 400 con la lista válida, modo `on` 200
con escritura atómica y hot reload efectivo, y reciclar devolviendo la negativa real del relay
(`not_confirmed`, 409) en vez de un éxito inventado.

Deuda declarada en T10b: reiniciar servicios desde el navegador no se implementó porque el relay no
puede reiniciarse a sí mismo, y en el contenedor la página no es alcanzable desde el navegador del host.

Commit de cierre de T10a: `0e92996` (módulo y pruebas) y `6e70e9a` (rama de ruta en el relay y este documento).
El plan de revisión de ese candidato salió medium, `reviewDue: false` (bajo presupuesto), con
autoverificación del escritor como camino: suites core 132/132, relay 451/451, packages 50/50 y la
verificación en vivo sobre un relay propio en 18788.

### L40 — El catálogo que el relay sirve no era el que los adaptadores leían

Medido contra un `/models` vivo: la entrada viene plana, con `input: ["text","image/jpeg","image/png",
"image/gif","image/webp"]` y `limit` en la raíz. Los dos adaptadores leían `meta.modalities.input` y
`meta.limit.context`, que no existen. Un campo ausente se lee igual que un catálogo que no dijo nada, así
que el defecto era mudo: todos los modelos llegaban text-only a opencode y a CPAMC, y ninguna ventana de
contexto se aplicaba.

Los tests no lo veían porque afirmaban la forma inventada, no la servida. Ahora los fixtures son la forma
medida y las dos direcciones quedan fijadas: MIME se vuelve token del host (cuatro MIME de imagen son un
`image`) y un modelo que el catálogo declara text-only nunca se asciende. Lo que el host no puede
expresar se descarta en vez de reenviarse.

Verificación: 0 de 11 modelos con visión antes, 7 de 11 después, con `deepseek-v4.1-flash-free` en ctx
200000 en los dos hosts. Suites: packages 62/62, test/ 583/583 con HOME aislado.

Commit: `09ceb43`.

### L41 — El home que el proceso cree tener, y el runner que miente

Medido en esta máquina: `bun -e 'process.env.HOME="/tmp/fakehome"; os.homedir()'` devuelve
`/home/polanco`. Node devuelve `/tmp/fakehome`. Bun 1.4.4 no honra `HOME` en `os.homedir()`.

La consecuencia no era sólo cosmética. Todos los módulos construían sus rutas con `homedir()`:
`~/.free-bridge`, `~/.pi/agent/pi-free-bridge`, `~/.bun/bin`. Un test que aislaba `HOME` en un
directorio temporal resolvía, en cambio, el home real — o sea que la isolation era ilusoria y el
aislamiento que protege el estado del dueño no existía bajo ese runner.

`resolveHome()` en `core/state.mjs` invierte la precedencia: un `HOME` explícito manda, en Windows manda
`USERPROFILE`, y sólo si no hay ninguno decide la plataforma. `relay.mjs` lleva su propia copia porque se
distribuye solo.

Queda un residuo que no se arregla desde el código: `bun test` comparte un único grafo de módulos entre
archivos, así que las constantes de nivel de módulo se calculan con el `HOME` del primer archivo. Un
archivo solo bajo `bun test`: 26/26. Dos archivos: 2 fallos por esa razón. El runner del repo es
`node --test test/*.test.mjs`; `test/settings.mjs` es un script suelto. Falta esa línea en el README, que
está congelado hasta que se decida la entrega.

Verificación: `test/` 588/588, `packages/` 62/62, y `bun test test/core-state.test.mjs` 26/26 (antes, 2
fallos).

Commit: `026ad12`.

### L42 — El 429 era el probe, y la espera del contenedor era un cinturón largo

La otra sesión arregló la causa raíz en `core/relay.mjs`: `probeWarp` aceptaba cualquier 200 como
"WARP listo", y un proxy contesta `/health` apenas arranca el proceso, segundos antes de que el túnel
admita un byte. Ahora exige `active > 0`, con tolerancia a un body que no declare el campo para no
declarar caído a un proxy compatible.

Verificado acá por dos vías. Primero el probe contra un stub: `active:0` no listo, `active:2` listo, 200
sin el campo listo, y una secuencia `0, 0, 2` espera y lo ve en el sondeo 3. Después la prueba que importa,
con un contenedor construido **sin** la espera del entrypoint: tres arranques en frío, volumen nuevo cada
uno, y los tres terminaron en `warpMode: auto` con 2 exits usables desde adentro. Su fix basta solo.

De ahí salió un defecto propio: mi espera de 90 s corría antes de que CPAMC arrancara, así que en una red
que no alcanza Cloudflare el contenedor parecía colgado minuto y medio. Baja a 20 s y queda como cinturón,
con una prueba que impide volver a estirarlo sin pensar (`container.test.mjs`, 14/14).

Commit: `5a9e9f6`.

### L43 — El panel es el hub; los plugins son conectores (y el plugin espera)

Decisión del dueño, textual en sustancia: el plugin se deja para después. El panel del relay se usa
aparte, y puede abrirse un puerto en Docker, pero **el panel tiene que ser agnóstico**: cualquiera
instala sólo relay + panel, lo conecta en modo OpenAI, y ve su estado. Si además hay plugins, el panel
funciona como hub: es el visualizador, y los plugins son conectores que alimentan lo que se ve o leen
lo que se configura. El plugin nunca es dueño de la interfaz.

Consecuencia de diseño: la puerta del panel se abre sola y no arrastra el tráfico. `RELAY_PANEL_PORT`
levanta un segundo listener que responde el panel y nada más; `/v1`, `/health` y el catálogo quedan
detrás. `RELAY_PANEL_HOST` decide la interfaz (por defecto loopback; un contenedor pide `0.0.0.0`
porque el puerto publicado llega a la interfaz del contenedor). Sin la variable, el relay es el de
siempre y el panel sigue donde estaba.

Medido hasta acá: `test/relay-panel-door.test.mjs` (2 pruebas) en verde, y `docker port` del contenedor
mostrando sólo lo publicado a propósito. La imagen que corre hoy es anterior al panel: se reconstruye.

## Plan de entrega — PRs encadenados

Decisión del dueño: la entrega va en **PRs encadenados**, acordados con la sesión que lleva la rama
`isues`. Esta es la única pasada de corte; el presupuesto de ~400 líneas por PR no se puede cumplir en
las dos primeras, y el motivo está abajo, no en ganas de cortar menos.

| # | PR | Commits | Líneas | Depende de |
|---|---|---|---|---|
| 1 | relay materializado + extracción del core | `a3176eb` `0b36923` `0b860b3` `73dc76c` | ~8.860 | — |
| 2 | puntero de estado + migración (S10, S15) | `ffdeb54` `f93be5e` `a3b6399` `1fba442` `8af792c` `c1cf230` | ~3.460 | 1 |
| 3 | adaptadores de host: opencode, CPAMC, imagen | `a1a67fc` `c8335df` `bce95bc` `0c3b560` `79e8206` `8612f72` | ~2.680 | 1, 2 |
| 4 | paridad de menú (S16, T7-T9) | `ff123fb` `d3ebe67` + docs | ~800 | 3 |
| 5 | defectos del contenedor en WARP | `ef78e04` `93f6478` `34856d6` `5a9e9f6` + docs | ~330 | 3 |
| 6 | panel del puente (S17, T10) | `0e92996` `6e70e9a` `09ceb43` `026ad12` `2314add` + docs | ~1.900 | 2, 3 |

Por qué 1 y 2 no bajan de 400: `relay.mjs` entra al repositorio como archivo materializado (es código
que ya se distribuía, mudado de lugar, no lógica nueva), y la máquina de estado + migración son un
contrato con reglas propias (S10 trae 12 reglas, S15 copia y repunta). Cortarlas por commit dejaría
PRs que no se pueden probar solos. El resto sí entra en el presupuesto.

Regla de orden — **corregida por medición, no por preferencia**: esta cadena va **primero**. La otra
sesión no puede aterrizar `isues` antes porque su rama está apilada sobre mi commit `361f6fb`: contra
`origin/master` sus unidades no forman un parche. Verificado acá, no aceptado de palabra:

| Medición | `origin/master` | Esta rama |
|---|---|---|
| líneas de `index.ts` | 5.280 | 2.374 |
| `core/relay.mjs` | no existe | existe |
| `republishRegistration`, `activationState` | 0 | presentes |

Cuatro de sus seis unidades tocan `index.ts` y se escribieron contra esta estructura. "Sus arreglos
primero" habría significado reescribirlos contra un `index.ts` de 5.280 líneas y perder la procedencia
de sus pruebas y de dos revisiones nativas. Eso es una reescritura, no un rebase.

Entonces: mi cadena aterriza primero, y `isues` viene después como su propia cadena sobre el master
nuevo (seis unidades de arreglo, ~1.100 líneas, ya revisada). `d56039b` (#39) *podría* ir sola contra
master, pero se descarta: lo único que destraba es sacar `RELAY_STDIN_LIFETIME=off` del contenedor, y no
vale una revisión nueva ni un corte extra. La variable se saca cuando aterrice `isues`.

Reparto de regiones confirmado con medición (`git diff -U0`, cero solapamiento): `relay.mjs` es de la
otra sesión en el import de `node:crypto`, `stdinIsLiveLease`, `armStdinLifetime` y la decisión de stdin
en `startServer` (~4875-4929), y mía en `loadPanel`, `panelDeps`, `startPanelDoor`, la ruta `/panel` y el
enganche de `RELAY_PANEL_PORT` (~5084). El camino del panel no lee stdin en ningún punto: 0 ocurrencias,
porque el lease del #39 se decide desde el descriptor y un segundo lector haría mentir esa medición.
