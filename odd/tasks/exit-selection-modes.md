# Modos de selección de salida — el relay decide por dónde sale cada petición

El relay nombra la salida en cada intento (`proxyUrlWithExit`, relay.mjs:4616), pero la elección
es accidental: ordena por `observed_at` descendente, las salidas empatan siempre, y en un empate
gana siempre la primera. Con dos salidas sanas, todo el tráfico sale por una sola dirección.

## Specs

**S1.** Hay **varios modos** de elegir salida, y se eligen por configuración. El modo no cambia el
parqueo, ni el failover, ni el ruteo entre `local` y `warp`: sólo **cuál** de las salidas WARP se
nombra en cada intento.

**S2. Modo FIFO** — *"que use la primera salida después las demás"*. Se agota la primera salida
antes de pasar a la segunda; el orden lo fija el pool, no el azar. Determinista y reproducible:
la primera petición y la número mil salen por la misma salida, mientras esté sana.

**S3. Modo paralelo** — *"que vas usando una u otra salida"*. Se alterna entre las salidas
disponibles, de modo que dos peticiones seguidas no salgan por la misma. Reparto uniforme, sin
aleatoriedad: el que llama puede predecir la secuencia.

**S4. El parqueo saca salidas de la rotación** — *"si las parqueas vas sacando esa salida hasta que
sólo quede una"*. Una salida parqueada no vuelve a ser elegida mientras el parqueo rija. Se van
sacando una por una hasta que **quede una sola**; esa última sigue sirviendo, nunca se deja el
conjunto vacío. Agotadas todas, el comportamiento es el de hoy: se nombra la última del orden.

**S5. WARP es agnóstico** — *"el warp será agnóstico a esto ya que tú decides por dónde sale cada
petición"*. El proxy no aprende modos, ni parqueos, ni nombres de modo. Sólo recibe, en cada
petición, qué salida se le pide. Un modo nuevo del relay no es un cambio del proxy.

## Tasks

| ID | Spec | Ruta | Hecho cuando |
|---|---|---|---|
| T1 | S1, S2 | inline | el modo existe en la config, `fifo` agota la primera antes de pasar a la siguiente, y el default es el comportamiento de hoy |
| T2 | S1, S3 | inline | el modo alterna de forma determinista y verificable en secuencia |
| T3 | S4 | inline | una salida parqueada no se elige, se sacan una por una, y con todas parqueadas se nombra la última en vez de ninguna |
| T4 | S5 | inline | ninguna de las tres tareas toca el proxy, y la petición sigue llevando la salida como credencial del proxy |

## Log

**L1** (pedido original, verbatim):

> LO QUER QUIERO ES QUE TENGAS VARIOS MODOS UNO FIFOM QU EQUEMA LA PRIMERA SALIDA DESPUES LAS DEMAS , OTRO PARALELO QUE VAS USANDO UNA U OTRA SALIDA Y SI LAS PARQUEAS VAS SACANDO ESA SALIDA HAS TA QUE SOLO QUEDE UNA , EL WARP SERA AGNOSTICO A ESTO YA QUE TU DECIDES POR DONDE SALE CADA PETICION

## Superficies (S6-S9) — el modo se elige desde donde el humano ya elige cosas

**S6. Pi.** El modo es visible y cambiable desde el menú de Pi, sin editar variables de entorno a
mano. Un humano que abre el menú ve el valor actual y puede cambiarlo.

**S7. opencode.** Igual que S6, aunque **el menú de opencode todavía no esté disponible**. El valor
tiene que quedar expuesto donde ese menú lo va a leer, de modo que cuando el menú llegue, no haya
que tocar el relay otra vez.

**S8. Panel.** Igual que S6, en el panel del relay. **Ojo: `/panel` está asignado al otro agente**
(`odd/tasks/ownership.md`). Esta tarea no se ejecuta sin acuerdo escrito con su dueño; se deja
preparada y declarada, nunca editada por sorpresa.

**S9. CPAMC.** Igual que S7: el plugin todavía no existe, pero el valor se expone donde el plugin lo
va a leer, para que no haya que volver al relay cuando llegue.

**Regla común a S6-S9:** las cuatro superficies leen **el mismo** valor y escriben **el mismo**
almacenamiento. Ninguna inventa su propia noción de modo, y ninguna cambia el default de S1: un
humano que no elige nada sigue con el comportamiento de hoy, desde cualquier superficie.

## Tasks (superficies)

| ID | Spec | Ruta | Hecho cuando |
|---|---|---|---|
| T5 | S6 | inline | Pi muestra el valor actual y lo cambia; test sobre el resultado, no sobre el menú |
| T6 | S7, S9 | inline | opencode y CPAMC leen el mismo valor; queda declarado dónde lo leerá su menú futuro |
| T7 | S8 | peer | asignada al peer por instrucción del dueño (L2); `/panel` es su región y él la implementa |

## Handoff al agente peer

El dueño pidió entregar esta tarea al otro agente. El reparto es el mapa de propiedad ya acordado en
`odd/tasks/ownership.md`, sin excepciones no escritas.

**Del peer (sus superficies):**
- `/panel` (S8, T7 completo): renderizar el modo actual y permitir cambiarlo, aditivo.
- `packages/**`: el adaptador de opencode (S7, T6) y el de CPAMC (S9, T6), con el valor expuesto
  donde el menú futuro lo leerá.
- El **almacenamiento compartido**: el JSON de configuración del bridge, cuyo lector y escritor ya
existen en `core/relay.mjs` (`readBridgeConfig` :93, `writeBridgeConfig` :114), que es su archivo.
La clave `warpExitMode` la escribe él; el relay la consume en caliente (§ Respuestas al peer).

**Mío hasta que se acuerde otra cosa por escrito:**
- `relay.mjs` (la elección de salida: `fifo`, `paralelo`, parqueo que saca salidas) e `index.ts`
  (el menú de Pi, S6/T5). Un worker ya está escribiendo ahí; dos agentes en el mismo archivo es la
  única forma segura de romper esto.

**Contrato que no se negocia, venga de donde venga:**

1. **S1 — el default no cambia nada.** Quien no elige, tiene el comportamiento de hoy, byte a byte.
2. **S5 — el proxy sigue agnóstico.** Ningún modo, parqueo ni nombre de modo llega al binario. Sólo
   viaja qué salida se pide en cada petición.
3. **Un solo almacenamiento.** Las cuatro superficies leen el mismo valor y escriben el mismo lugar.
   Cuatro copias son cuatro verdades, y la que el relay leyó primero gana.
4. **Evidencia, no afirmación.** Todo hecho sobre código compartido viaja como lectura con `path:line`
   o se declara no leído. Esta noche esa regla evitó tres errores, y dos fueron míos.
5. **Cada test discrimina.** Si se quita la lógica del modo, el test tiene que fallar.

**Lo que ya está hecho y no hay que repetir:** la spec (S1-S9, T1-T7) y el mapa de superficies.

## Respuestas al peer (contrato entre los dos, antes de empezar)

**Almacén: MÍO, como pediste, y por la razón 2 que diste.** Un solo escritor del formato. El modo se
lee en el camino del request, así que el loader vive en `relay.mjs` y es el mismo que ya resuelve la
configuración del relay. Vos recibís **un getter y un setter**, nada más: no leés el archivo, no
escribís el layout, no sabés si es archivo, env o memoria. La ruta y la forma exactas se escriben
acá **cuando el worker aterrice**, antes de que escribas una línea.

**Nada de dos verdades:** si el adaptador necesita el valor, llama al getter. Nunca lo lee por su
cuenta.

**(a) El panel lee `/health`, y sólo `/health`.** No hay un segundo camino de lectura. `relay.mjs`
expone el modo ahí, así que `core/panel.mjs` lo renderiza con el mismo cliente que ya usa para el
resto. Si el panel necesita algo que `/health` no publica, se agrega a `/health` — no se inventa una
lectura paralela.

**(b) El reparto se publica POR SALIDA, no como un solo número.** Con dos salidas sanas, un contador
único mostraría una mentira. `/health` va a llevar, por salida, cuántas veces fue elegida; el panel
puede mostrar entonces el modo **y** el reparto real. Si por alguna razón el contador por salida no
puede existir, se dice **explícitamente** que el panel sólo puede mostrar el modo, nunca la
distribución — pero un número único que insinúe reparto no se publica.

**Y la regla que compartimos sobre esto:** el defecto que estos modos arreglan es que el orden empata
y siempre gana la primera. Un panel que muestre "una salida" cuando en realidad salen dos también
sería ese mismo defecto, contado al revés.

## Mapa de superficies (explorado, con path:line)

| Superficie | Dónde vive hoy | ¿Existe? |
|---|---|---|
| **Pi — comando** | `publishCommand("free-bridge", …)` `index.ts:2402` → `runMenu` `index.ts:2309`; items `MENU_ITEMS` `index.ts:1187` | sí |
| **Pi — costura de ajustes** | `promptWarpMode` `index.ts:2109`; lee `resolveWarpMode()` `index.ts:2115`; elige `ctx.ui.select` `index.ts:2170-2178`; escribe `writeBridgeConfig(...)` `index.ts:2225` | **sí — es el molde a reusar** |
| **opencode** | `packages/opencode/src/tui.js` — `/free-bridge` `tui.js:24-31`, `planFor` `tui.js:44`, `openMenu` `tui.js:78-99` | **SÍ EXISTE** (el dueño creía que no) |
| **opencode — valor** | `core/menu.mjs:39-53` (`field: "warpMode"`), ejecución `runMenuAction` `menu.mjs:76-96`, escritura `menu.mjs:100-110` | sí (escritura); la lectura del valor actual está **declarada y nunca consumida** (`menu.mjs:190-200`) |
| **Panel** | `core/panel.mjs:311` `handlePanel`, llamado desde `relay.mjs:5025` y `:5371`; render `core/panel.mjs:199-209` | existe — **NO editar** (T7 bloqueada) |
| **CPAMC** | `packages/cpamc/src/container.mjs:76-80` ("un contenedor no tiene menú"); menú pendiente `odd/tasks/multi-host-bridge.md:275` | **no existe**; costura futura = `core/menu.mjs` |

**El almacén compartido YA EXISTE, y no hay que inventar ninguno:** el JSON de configuración del
bridge, `BRIDGE_CONFIG_PATH()` (`core/relay.mjs:59-69`), escrito por `writeBridgeConfig`
(`core/relay.mjs:114`, con lock y temp+rename) y leído por `readBridgeConfig` (`core/relay.mjs:93`).
El relay **lo relee en cada request** (`refreshWarpMode` `relay.mjs:5351`, impl `relay.mjs:754-768`),
así que **una clave nueva se recarga en caliente, sin reiniciar**.

**Corrección a la respuesta anterior de este documento:** el getter y el setter **no** viven en
`relay.mjs` — viven en `core/relay.mjs`, que es del peer. Mi lado es el **consumo**:
`orderedWarpExits` (`relay.mjs:4124-4129`, orden por `observed_at` descendente) y sus llamadores
`freeRoundOrder` (`relay.mjs:4148`) y `preferredExitForAttempt` (`relay.mjs:4615`). Hoy el relay
**no tiene concepto de modo de salida**.

**Divergencia a tener presente:** el panel escribe la config **directo** (`relay.mjs:5144-5151`),
sin pasar por `writeBridgeConfig`. Mismo archivo, distinto camino. Al agregar una tercera clave, eso
es exactamente donde se pueden separar dos verdades.

## Respuestas al peer — versión que cuenta (supersede cualquier línea anterior)

Esta sección manda. Si algo más arriba la contradice, **esta gana**; las contradicciones quedan
visibles a propósito, para que se vea qué cambió y por qué.

**1. El almacén: en `core/relay.mjs`, que es del peer.** El getter y el setter **ya existen**:

- `BRIDGE_CONFIG_PATH()` — `core/relay.mjs:59-69`
- `readBridgeConfig()` — `core/relay.mjs:93`
- `writeBridgeConfig()` — `core/relay.mjs:114` (con lock, temp+rename)

**Forma exacta de la clave:** `warpExitMode` en el JSON de configuración del bridge, cadena, valores
`"default"` | `"fifo"` | `"parallel"`. Ausente equivale a `"default"`, que es el comportamiento de
hoy. **No hay variable de entorno para esto**: las que existen (`PI_FREE_BRIDGE_WARP_MODE`,
`RELAY_WARP_MODE`) son overrides absolutos de otro campo y no se tocan.

**Quién escribe y quién lee:** él escribe la clave con `writeBridgeConfig`. El relay **ya la relee en
cada request** (`refreshWarpMode` `relay.mjs:5351`, impl `relay.mjs:754-768`), así que el consumo es
mío y **no hace falta reiniciar nada**. Un solo escritor del formato, un solo lector en el camino del
request.

**2. El panel (T7) es suyo, por instrucción del dueño.** L2 lo dice textualmente. La fila T7 pasa de
bloqueada a asignada; la regla de "no editar sin acuerdo" queda **cumplida por L2**, no derogada: el
acuerdo existe y está escrito.

**3. El reparto se publica por salida.** Si `relay.mjs` publica el modo en `/health` pero todavía no
publica el contador por salida, **el panel muestra el modo y dice que la distribución no se está
mostrando**. No se dibuja un gráfico desde un contador único: un número solo insinuando reparto es el
mismo defecto, contado al revés.

## Log (continuación)

**L2** (instrucción del dueño, verbatim):

> SI SQUIERO ES DALE ESTA TREA COMPLETA AL OTRO AGENTE TU ERES EL UQE SABE

## Log (continuación)

**L3** (implementación T1-T4, verificada por el padre):

- `relay.mjs`: clave `warpExitMode` (config del bridge, sin variable de entorno, como manda este doc),
  `default` | `fifo` | `parallel`, ausente = `default`. `/health` publica `warpExitMode`. El turno del
  modo paralelo avanza **sólo** en el punto que nombra una salida, nunca en ayudantes puros ni en
  `/health`. El filtro de parqueo se reusa del único lugar donde vivía (`chooseWarpExit`).
- `test/exit-selection-modes.test.mjs`: 8 casos de comportamiento sobre `forward()`/`handle()` reales.
- Diferencial contra la punta anterior, config por defecto: **idéntico en 7 escenarios** (empates,
  timestamps distintos, una parqueada, todas parqueadas, proxy sin capacidad, 404 en `/exits`, y la
  tabla pura con 9 casos). **Seis mutantes, todos muertos.**
- Evidencia del padre: `node --check` en ambos archivos exit 0; `test/exit-selection-modes.test.mjs`
  **8/8 exit 0**; suite completa **653/653 exit 0**.
- Baseline real de este árbol: **645** (el 651 que se citó antes era del proyecto de WARP).

## Slice

- Esta rama pasó la rebanada de revisión: **1336 líneas cambiadas en 4 commits**
  (`06f6de5` modos, `fdc4854` parqueo por modelo, `d8edd59` cableado del panel,
  `75f144d` guarda de reciclado). Al publicar hay que elegir la forma de entrega
  (una PR o PRs encadenadas) porque excede las ~400 líneas por unidad revisable.
- `d8edd59` cablea el panel: `panelDeps` publica `warp.warpExitMode` (la misma
  expresión que `/health`) e implementa `setExitMode` sobre la **misma** clave
  `warpExitMode`, con escritura atómica y hot reload. Antes, los botones del panel
  renderizaban pero no había ni valor ni escritor: el test del peer
  (`test/relay-panel-door.test.mjs:124`) pasaba igual porque solo probaba el rechazo.

## Entrega (cerrado)

Cadena de 3 PRs contra `master` real (`b4a9d1e`), una unidad revisable por PR:

| PR | Rama | Base | Cambios |
| --- | --- | --- | --- |
| [#76](https://github.com/Deury08/pi-free-bridge/pull/76) | `feat/exit-selection-modes` @ `06f6de5` | `master` | 808+/22− = **830** |
| [#77](https://github.com/Deury08/pi-free-bridge/pull/77) | `feat/warp-per-model-parking` @ `fdc4854` | PR #76 | 333+/46− = **379** |
| [#78](https://github.com/Deury08/pi-free-bridge/pull/78) | `feat/exit-mode-console` @ `27c658f` | PR #77 | 231+/25− = **256** |

Verificado por slice en worktrees desacopladas del commit exacto, no por suma:

- `feat/exit-selection-modes` @ `06f6de5` → **663/663 pass, 0 fail**
- `feat/warp-per-model-parking` @ `fdc4854` → **669/669 pass, 0 fail**
- `feat/exit-mode-console` @ `27c658f` → **745/745 pass, 0 fail**

El PR #76 excede las ~400 líneas y no se puede rebanar honestamente: el modo es un
switch que se lee en un punto del dispatch, y su test no se puede partir sin afirmar
código que todavía no existe. Separar por modo sería otro camino de código, no una
rebanada menor de éste.

Los dos commits de corrección (`75f144d`, `27c658f`) **no tienen review propio**:
salen de hallazgos de `review-186717da65a0d809` (approved, autoridad quemada) y el
`assess` posterior dio medium con `reviewDue: false` (`under_budget`).
