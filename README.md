# MVTS — Map View Traffic System (Caso de Estudio: Minera)

Sistema distribuido para monitoreo y control de tránsito de vehículos de acarreo minero, gestión remota de semáforos, detección y registro preventivo de congestiones, y reportes gerenciales de material transportado (día, semana y mes).

Implementado en **TypeScript + Node.js**, aplicando los 5 principios **S.O.L.I.D.**, arquitectura hexagonal y **5 estrategias distintas de comunicación distribuida**:
- **MQTT (Pub/Sub)** — Telemetría GPS vehicular (QoS 0 + LWT) y bus interno de eventos (QoS 1 + Retain).
- **Sockets TCP puros** — Comunicación bidireccional con firmware de controladores de semáforos (`HELLO`, `HEARTBEAT`, `STATE_REPORT`, `SET_STATE`, `COMMAND_ACK`).
- **gRPC (HTTP/2 + Protocol Buffers)** — Reporte transaccional de entregas de material (`proto/mvts.proto`) y comunicación interna tipada entre microservicios.
- **WebSockets (Full-Duplex)** — Actualización en tiempo real del mapa de la mina y alertas push de congestión al Centro de Control.
- **REST / HTTP** — Consultas operacionales, comandos explícitos y generación/descarga de reportes gerenciales en CSV y JSON.

## Arranque Rápido

```bash
npm install
npm run build
npm test
MVTS_ALLOW_INSECURE_DEMO=1 npm run start:all
```

El comando de arranque muestra una advertencia: **esta demo todavía no cifra ni autentica los canales**. En PowerShell: `$env:MVTS_ALLOW_INSECURE_DEMO='1'; npm run start:all`. No exponerla a una red no confiable. Para preparar certificados locales de la futura integración segura: `npm run security:setup` (ver [contrato de seguridad](docs/CONTRATO_DE_SEGURIDAD.md)).

Una vez iniciado en modo demo:
- **Centro de Control (PC Operador)**: http://localhost:4100
- **Dispositivo Gerencial (Visor de Reportes)**: http://localhost:4200

## Documentación Entregable

- [Arquitectura, S.O.L.I.D. y Justificación de Estrategias de Comunicación](docs/ARQUITECTURA_Y_COMUNICACION.md)
- [Manual de Instalación, Ejecución y Demostración](docs/MANUAL_DE_EJECUCION.md)
- [Contrato gRPC Protocol Buffers](proto/mvts.proto)
- [Contrato común de seguridad y estado de implementación](docs/CONTRATO_DE_SEGURIDAD.md)
- [Reparto del tercer avance](docs/REPARTO_TERCER_AVANCE.md)
