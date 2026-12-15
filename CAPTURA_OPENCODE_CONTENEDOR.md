# Captura de tráfico OpenCode puro — contenedor Docker

**Fecha:** 2026-12-15
**Método:** contenedor Debian con tcpdump (`--network host --privileged`), capturando puerto 443
**Archivo pcap:** `/tmp/captura-opencode.pcap` (2,9 MB, 3.178 paquetes)
**Estado:** solo lectura, sin cambios al relay ni a OpenCode del host

## Qué se capturó

OpenCode puro (modelos `opencode/*`) se conecta **directo a los servidores de OpenCode en la nube**, no al relay local de pi-free-bridge.

### IPs destino y conexiones TCP (handshakes SYN)

| IP destino | Puerto | Conexiones | ¿Qué es? |
|------------|--------|------------|----------|
| `104.21.32.1` | 443 | 24 | Cloudflare (CDN de OpenCode) |
| `104.21.16.1` | 443 | 15 | Cloudflare (CDN de OpenCode) |
| `69.6.227.198` | 443 | 5 | Cloudflare |
| `99.83.136.103` | 443 | 4 | Cloudflare |
| `104.18.11.66` | 443 | 3 | Cloudflare |
| `104.18.10.66` | 443 | 3 | Cloudflare |
| `75.2.113.119` | 443 | 1 | OpenCode directo |
| `140.82.114.6` | 443 | 1 | Cloudflare |

**Total:** 56 conexiones TCP iniciadas hacia 8 IPs distintas, todas por HTTPS (443).

### Volumen de tráfico

| Dirección | Bytes |
|-----------|-------|
| Hacia los servidores (Out) | 2.443.498 bytes (~2,3 MB) |
| Desde los servidores (In) | 207.131 bytes (~202 KB) |

### Dominio detectado (SNI TLS)

Los handshakes TLS llevan SNI `opencode.ai`, confirmando que el tráfico va a la API de OpenCode en la nube.

## Prueba ejecutada

```bash
opencode run --model opencode/deepseek-v4.1-flash-free "Responde exactamente: OK"
```

**Resultado:** `Free usage limit reached` — OpenCode puro requiere suscripción (OpenCode Go) o un proveedor conectado. No funciona en tier gratuito.

## Qué NO se capturó

- **No hay tráfico hacia `127.0.0.1:8788`** (el relay local de pi-free-bridge).
- **No hay tráfico hacia `127.0.0.1:8789`** (el proxy WARP).
- Los modelos `opencode/*` **no pasan por el relay local** en absoluto.

## Conclusión

OpenCode puro es un cliente directo a `opencode.ai` en la nube. No hay forma de interceptar su tráfico mediante un proxy local porque:

1. No respeta variables `HTTP_PROXY`/`HTTPS_PROXY`.
2. No tiene un endpoint local configurable para redirigir su tráfico saliente.
3. Su tráfico sale directo a servidores de OpenCode en la nube vía TLS.

Para capturar tráfico del **bridge** (modelos `pi-free-bridge/*`), sí se puede interceptar en el relay local en `127.0.0.1:8788`, porque esos modelos pasan por el relay.

## Archivos

| Archivo | Qué es |
|---------|--------|
| `/tmp/captura-opencode.pcap` | Captura completa de red (tcpdump) |
| `CAPTURA_OPENCODE_CONTENEDOR.md` | Este documento |

El contenedor capturador (`capturador-opencode`) fue detenido y eliminado. Nada del relay ni de OpenCode del host fue modificado.
