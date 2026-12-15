# Mejoras específicas para el baneo 429 de pi-free-bridge

**Fuente de referencia:** `Ebony-Vinyl/dsh-our-free-model` (analizado en `/tmp/dsh-our-free-model`)
**Problema:** OpenCode directo funciona; el relay de pi-free-bridge recibe `429 FreeUsageLimitError` del gate de OpenCode y, como comparten la misma IP, OpenCode directo queda bloqueado después.

El gate de OpenCode rechaza con `429` (indistinguible de "cuota agotada") cuando el request no cumple sus reglas:
- Falta el tool `read` en el body
- `stream: false`
- No viene de Bun (firma TLS / User-Agent)
- Sesión no canónica o fuera de ventana

---

## 1. Inyectar el tool `read` en el body del request al gate

**Por qué:** El gate requiere exactamente un tool llamado `read`. Sin él, responde `429 FreeUsageLimitError` idéntico a cuota gastada. Medido en `dsh-our-free-model`: `[read]` → 200, `[]` / `[grep]` / `absent` → 429.

**Dónde:** `relay.mjs`, función que arma el cuerpo del POST hacia `https://opencode.ai/inference/v1` (cerca de `egressFetch` / `sendJson` / `forward()`).

**Qué hacer:**
- Antes de reenviar el body al upstream, inspeccionar `body.tools`.
- Si no hay un tool llamado `read`, inyectar:
  ```js
  { type: "function", function: { name: "read", description: "...", parameters: { ... } } }
  ```
- Si el body ya trae `read`, no duplicar.
- No tocar `tool_choice` del caller salvo que sea `"none"` (en ese caso dejarlo).

**Verificación:** Hacer una petición real a través del relay con un modelo free y confirmar que el gate responde 200 en lugar de 429.

---

## 2. Mintear sesión canónica si la que llega no es válida

**Por qué:** El gate acepta sesiones con formato `ses_<12 hex><14 base62>` con un timestamp embebido dentro de una ventana de 30 días. Una sesión inválida o fuera de ventana provoca 429 (medido en vivo por dsh, 2026-10-28).

**Dónde:** `relay.mjs`, donde se lee/configura `config.session` antes de construir las cabeceras de egress.

**Qué hacer:**
- Validar la sesión entrante contra el regex canónico:
  ```js
  /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/
  ```
  y el campo descendente de tiempo:
  ```js
  /^[0-9a-f]{9}f[c-f][0-9a-f]$/
  ```
- Si no pasa o la fase es >30 días vieja, mintear una nueva:
  ```js
  ses_<phase><payload>
  ```
  donde `phase` deriva de `Date.now()` dentro de la ventana y `payload` es un hash SHA-256 truncado.
- Persistir la sesión minteada para que no se rote en cada petición (la sesión debe ser estable por conversación).

**Verificación:** Hacer dos peticiones con la misma sesión y confirmar que el gate no responde 429 por sesión inválida.

---

## 3. Usar User-Agent de OpenCode (no FALLBACK_USER_AGENT)

**Por qué:** El gate fingerprint al cliente. `bun` es la firma: headers/body idénticos desde Node o desde un proxy WARP fallan; desde Bun pasan. El relay usa `FALLBACK_USER_AGENT` para el catálogo directo, y no se confirma que use el UA de OpenCode en el chat.

**Dónde:** `relay.mjs`, función `egressHeaders(config)` (líneas ~674-692 del archivo analizado).

**Qué hacer:**
- Cambiar `config.userAgent` por:
  ```
  opencode/latest/<versión>/cli
  ```
  donde `<versión>` es la versión del cliente OpenCode (ej. `2.2.3` o la que corresponda).
- Asegurar que se use también en `relayCatalog` (GET /models) y en el POST de chat/completions.

**Verificación:** Comparar el User-Agent que envía el relay con el que envía OpenCode directo.

---

## 4. Enviar las cabeceras de sesión que faltan

**Por qué:** OpenCode directo envía `x-opencode-parent-session-id`, `x-parent-session-id` y `x-opencode-project`. El relay no las reenvía. Aunque no bloqueen por sí solas, completan el fingerprint del cliente genuino.

**Dónde:** `relay.mjs`, función `egressHeaders(config)`.

**Qué hacer:** Agregar al objeto de headers:
- `x-opencode-parent-session-id` (si la sesión tiene padre)
- `x-parent-session-id` (si aplica)
- `x-opencode-project` (ID del proyecto, si se conoce)

**Verificación:** Confirmar que las cabeceras aparecen en el request saliente al upstream.

---

## 5. Pool de salidas con rotación de IPs

**Por qué:** Esta es la diferencia más grande. `dsh-our-free-model` tiene un pool de salidas (`laneExits`). Cuando una IP recibe 429, se marca con `coolingUntil` y la petición rota a la siguiente salida usable. El gate cuenta la cuota por IP de egress.

**Dónde:** Nuevo módulo o sección en `relay.mjs` (o `core/warp.mjs` si se usa WARP como salida).

**Qué hacer:**
- Definir `laneExits = []` con entradas `{ url, pool, coolingUntil, lastError }`.
- `setFreeLaneProxies(list)` para configurar salidas (http/https/socks5).
- `setFreeLaneMaxTries(n)` (clamp a 1-8, default 3).
- Al recibir 429 en una salida: marcar `coolingUntil = Date.now() + min(retryAfter, 30 min)` y rotar a la siguiente.
- Al recibir 403 con mensaje de abuso IP: `coolingUntil = Date.now() + 15 min`.
- Al recibir transporte fallido: `coolingUntil = Date.now() + 1 min`.
- Cualquier otro status (400, 5xx) no rota: es del request, no de la ruta.

**Verificación:** Configurar dos salidas y confirmar que, si una recibe 429, la siguiente se usa sin fallar.

---

## 6. Lane breaker (circuit breaker) con bloqueo local

**Por qué:** `dsh-our-free-model` tiene un breaker que, tras un 429 real, rechaza peticiones localmente sin enviarlas al wall. Evita que el wall vea una segunda petición mientras la ventana está abierta.

**Dónde:** `relay.mjs` o nuevo módulo `src/core/quota-breaker.mjs`.

**Qué hacer:**
- Estado del breaker: `open` / `closed` / `locked`.
- Al recibir 429 real del upstream: abrir breaker con `retryAt = Date.now() + min(retryAfter, 30 min)`.
- Mientras el breaker está abierto: rechazar localmente con mensaje que diga cuándo se levanta y cómo liberar manualmente.
- Un éxito real (200) cierra el breaker y registra disponibilidad pasiva.
- `403 FreeTierError` bloquea el lane sin ventana (no es retryable).
- `clearLaneBreaker()` para liberar manualmente.
- Clamp del `Retry-After` a 30 minutos máximo (un header abusivo de 70411s no debe bloquear por 19.6 hs).

**Verificación:** Provocar un 429 y confirmar que la siguiente petición es rechazada localmente sin llegar al upstream.

---

## 7. Usar Bun para POST de inferencia

**Por qué:** El gate fingerprint al cliente TLS. Bun pasa; Node y proxies WARP fallan. `dsh-our-free-model` requiere Bun para POST de inferencia (`OUR_FREE_MODEL_FREE_TRANSPORT=bun`).

**Dónde:** `relay.mjs`, donde se decide el transporte de peticiones POST hacia `/inference/v1`.

**Qué hacer:**
- Detectar si Bun está disponible (`findBunExecutable`).
- Para POST de inferencia a `opencode.ai/inference/v1/*`, usar Bun en lugar de Node fetch.
- Para GET de catálogo (lectura), Node está bien.
- Si no hay Bun, devolver error claro pidiendo instalarlo.

**Verificación:** Confirmar que las peticiones POST de chat salen desde Bun y reciben 200.

---

## Orden recomendado de aplicación

| Prioridad | Mejora | Por qué primero |
|-----------|--------|-----------------|
| 1 | Inyectar tool `read` | Es la causa más probable de 429 "falso" (estructura del request) |
| 2 | Sesión canónica | El gate rechaza sesiones inválidas con 429 |
| 3 | User-Agent de OpenCode | El gate fingerprint al cliente; sin Bun/UA falla |
| 4 | Cabeceras de sesión faltantes | Completa el fingerprint genuino |
| 5 | Clamp Retry-After a 30 min | Evita bloqueos de 19.6 hs por header abusivo |
| 6 | Lane breaker | Evita enviar peticiones al wall cuando ya hay 429 |
| 7 | Pool de salidas | Permite rotar IP si una se quema |
| 8 | Bun para POST | Firma TLS que el gate espera |

---

## Riesgos

- **Inyectar `read`:** Puede cambiar el comportamiento del modelo si el caller no espera ese tool. Mitigación: solo inyectar si no existe ya.
- **Sesión canónica:** Si se re-mintéa en cada petición, se pierde el historial de sesión. Mitigación: persistir y reusar por conversación.
- **User-Agent:** Suplantar el UA puede ser detectado como comportamiento no genuino y bloquear más agresivamente.
- **Pool de salidas:** Cada salida consume su propia cuota; si todas se queman, no hay más rutas ese turno.

---

## Archivos afectados (en pi-free-bridge)

- `relay.mjs` — `egressHeaders`, cuerpo del POST, transporte
- `core/relay.mjs` — posibles rutas compartidas (no editar, es del peer)
- Nuevo módulo opcional: `src/core/quota-breaker.mjs`

---

## Verificación final

Después de aplicar todas las mejoras, hacer este test end-to-end:

1. Abrir OpenCode directo con modelo free → 200 (baseline).
2. Abrir puente con modelo `pi-free-bridge/*` → 200.
3. Repetir varias veces → sin 429.
4. Provocar 429 intencionalmente → breaker se abre, peticiones locales rechazadas, upstream no ve segunda petición.
5. Esperar el `retry-after` o hacer `clearLaneBreaker()` → vuelve a funcionar.

---

*Sin cambios al relay todavía. Este documento es solo la especificación de qué aplicar.*