# Seguridad REST, WebSocket y acceso web (aporte de Ángel)

Alcance: `src/web-servers/`, `web/`, `src/shared/security/Web*.ts`, los `main.ts` de los servicios con REST y `WebSocketGateway.ts`.
Evidencia: `tests/unit/WebAuth.test.ts` y `tests/integration/WebSecurity.test.ts`.

## Modos

| Modo (`MVTS_SECURITY_MODE`) | Comportamiento |
| --- | --- |
| `demo` (por defecto) | HTTP/WS en claro y sin autenticación; sirve para el arranque simple. **No** es un modo protegido. |
| `secure` | HTTPS/WSS con certificados de la CA local, login por rol, token firmado, allowlist de orígenes, autorización por función. Falla cerrado si falta algún material. |

## Arranque seguro (misma máquina o demo desde otra computadora)

```powershell
# 1. Certificados de desarrollo (incluye el host/IP desde el que se hará la demo)
$env:MVTS_CERT_IPS = "192.168.1.20"      # IP del equipo servidor
$env:MVTS_CERT_DNS = "mvts.local"        # opcional
npm run security:setup

# 2. Configuración (nunca se versiona)
$env:MVTS_SECURITY_MODE = "secure"
$env:MVTS_OPERATOR_PASSWORD = "<mínimo 12 caracteres>"
$env:MVTS_MANAGER_PASSWORD  = "<distinta de la del operador>"
$env:MVTS_PUBLIC_HOSTS = "192.168.1.20,mvts.local"   # orígenes web permitidos además de localhost
npm run start:all
```

En el equipo cliente: importar `certs/ca.crt` como CA de confianza (solo la CA, nunca las llaves) y abrir
`https://<IP-del-servidor>:4100` (operador) o `https://<IP-del-servidor>:4200` (gerencia).
Usuarios por defecto: `operador` y `gerencia` (`MVTS_OPERATOR_USER` / `MVTS_MANAGER_USER`).

## Controles implementados

| Control | Dónde |
| --- | --- |
| HTTPS (TLS ≥ 1.2) en las cuatro APIs REST, el WebSocket (WSS) y los dos sitios web | `WebSecurity.createServer` + identidades `vehicle-manager`, `traffic-light-manager`, `congestion-engine`, `report-generator`, `web-operator`, `web-manager` |
| Login por sitio: el sitio del operador solo emite tokens `operator`; el de gerencia solo `manager`. Límite de 10 intentos/min por IP, comparación en tiempo constante | `StaticWebApp.ts`, `WebAuth.ts` |
| Token HMAC-SHA256 con rol y caducidad (2 h) firmado con `web-session.key` | `WebAuthenticator` |
| Autorización por rol (`mayUseWebFeature`): operador → mapa y semáforos; gerencia → solo reportes | `WebSecurity.requireFeature` en cada `main.ts` |
| Upgrade WS: valida `Origin` y token (subprotocolo `mvts.v1, bearer.<token>`, no por URL); gerencia o sin token → 403/401; caducidad revisada en cada mensaje | `WebSocketGateway.attach` |
| Validación de comandos WS (color, modo, tipos), carga máxima 8 KiB (WS) y 16 KiB (JSON REST) | `WebSocketGateway.ts`, `main.ts` |
| `requestedBy` se toma del token, no del cliente | `requireFeature` y `WebSocketGateway` |
| CORS con allowlist (`localhost`, hostname, `MVTS_PUBLIC_HOSTS`, `MVTS_ALLOWED_ORIGINS`), solo `GET/PUT/PATCH` y cabeceras `Authorization`/`Content-Type` | `WebSecurity.corsMiddleware` |
| El navegador usa el host con el que se abrió la página (no `localhost` fijo); el valor se sanea | `/config.js` en `StaticWebApp.ts` |
| CSP, `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy: no-referrer`; sin `onclick` en línea | `StaticWebApp.ts`, `web/control-center/app.js` |
| Exportaciones de reportes con token (descarga por `fetch`, no `window.open`) | `web/managerial-viewer/app.js` |

## Límites conocidos (no declarar como implementado)

- `/health` queda abierto (solo estado del servicio) y las rutas `/api/*` exigen token en modo seguro.
- Los tokens viven en `sessionStorage`; no hay revocación individual ni renovación (caducan a las 2 h).
- Las credenciales de demostración vienen del entorno; no hay gestión de usuarios.
- El visor/centro usan `innerHTML` con datos del servidor; los datos hoy provienen de componentes internos autenticados por los otros canales (MQTT/gRPC/TCP).
- MQTT, TCP y gRPC siguen su propio trabajo de seguridad (David, Shen, Darío); en este avance solo se garantiza el canal navegador ↔ servicios.
- Los certificados duran 30 días y la CA es de desarrollo.
