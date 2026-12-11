# Seguridad implementada (prueba de concepto MVTS Minera)

El sistema opera en dos modos: `secure` (mTLS/HTTPS y control de permisos) y
`demo` (protocolo original sin protección, **solo en una red confiable** y con
`MVTS_ALLOW_INSECURE_DEMO=1` al usar el orquestador). El modo seguro comprueba
materiales y credenciales antes de lanzar los procesos; **no** hace fallback
silencioso a canales en claro. Los servicios ejecutados individualmente deben
recibir el mismo entorno, incluido `MVTS_SECURITY_MODE=secure`.

## Canales e identidades

| Enlace del caso minero | Comunicación y motivo | Protección real en modo seguro |
| --- | --- | --- |
| Camión → broker → gestor de vehículos | MQTT Pub/Sub QoS 0 para posiciones frecuentes, QoS 1/LWT para eventos importantes; desacopla productores y consumidores en red inalámbrica. | MQTT sobre TLS mutuo, CA local, certificado único por `CAM-01`…`CAM-06`, ACL por tópico que impide publicar telemetría de otro camión, validación de payload. |
| Gestor de semáforos ↔ controlador de campo | TCP NDJSON bidireccional, heartbeat y confirmación `COMMAND_ACK` del actuador, con baja latencia. | TLS mutuo; `HELLO` ligado al CN verificado `SEM-01`…`SEM-05`, validación de tamaño/estructura, secuencia creciente, vínculo del ACK con su socket y comando pendiente, timeout; sin ACK no se registra el cambio físico como ejecutado. |
| Camión → gestor de vehículos; motor/reportes → servicios | gRPC/HTTP2 + Protobuf para reportes de material transaccionales y RPC tipados entre servicios. | TLS mutuo y autorización por método/identidad (`vehicle_id` debe coincidir con el certificado del camión); deadlines y validación. |
| Centro de control ↔ motor de congestiones | WebSocket full-duplex para mapa y alertas push sin polling. | WSS, token de operador firmado, allowlist de origen, comandos atribuidos a la identidad autenticada, tamaños acotados. |
| Navegadores ↔ APIs REST y visor gerencial | HTTPS/REST para consultas, órdenes explícitas y descarga CSV/JSON. | HTTPS con certificados locales, tokens de operador/gerencia con permisos separados, CORS restringido, validación y límites de tamaño. |

La CA se genera con `npm run security:setup` en `certs/` (excluido por Git).
Su llave privada debe permanecer solo en el entorno de desarrollo; cada nodo
físico recibiría únicamente `ca.crt` y su propio par de certificado/llave. Las
contraseñas web se reciben de `MVTS_OPERATOR_PASSWORD` y
`MVTS_MANAGER_PASSWORD`, no se guardan en el repositorio. Para un despliegue
real se requeriría PKI administrada, renovación/revocación, firewall,
resguardo de secretos y controles operativos adicionales. Los controladores y
camiones de esta entrega son **simuladores en procesos independientes**, no
firmware desplegado en hardware minero.

## Evidencia de verificación

- `npm run build`: TypeScript estricto.
- `npm test`: pruebas unitarias e integración de TLS/ACL MQTT, mTLS y permisos
  gRPC, autorización HTTPS/WSS y canal TCP/TLS; prueba completa de
  telemetría → mapa/alerta → cambio de semáforo/ACK → entrega → reportes
  diarios, semanales y mensuales; también rechazos sin autorización.
- `docs/SEGURIDAD_MQTT.md` y `docs/SEGURIDAD_WEB.md`: detalle de los dos
  adaptadores. El informe UML de componentes/despliegue y su explicación se
  mantienen **fuera del repositorio** hasta autorización del equipo.
