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
npm run security:setup
```

Para iniciar **en modo seguro**, define `MVTS_SECURITY_MODE=secure`,
`MVTS_OPERATOR_PASSWORD` y `MVTS_MANAGER_PASSWORD` (distintas y con al menos
12 caracteres) en tu entorno; después ejecuta `npm run start:all`.
En PowerShell:

```powershell
$env:MVTS_SECURITY_MODE='secure'
$env:MVTS_OPERATOR_PASSWORD=Read-Host 'Clave del operador'
$env:MVTS_MANAGER_PASSWORD=Read-Host 'Clave de gerencia'
npm run start:all
```

Una vez iniciado:
- **Centro de Control (PC Operador)**: https://localhost:4100
- **Dispositivo Gerencial (Visor de Reportes)**: https://localhost:4200

Los certificados son de desarrollo y están firmados por una CA local: confía
**solo** en `certs/ca.crt` para esta demostración (nunca subas llaves a Git).
Para ejecutar el prototipo anterior sin cifrado, se requiere consentimiento
explícito: `MVTS_ALLOW_INSECURE_DEMO=1 npm run start:all` (solo red confiable).
Consulta [seguridad y limitaciones](docs/SEGURIDAD_IMPLEMENTADA.md) y
[manual de ejecución](docs/MANUAL_DE_EJECUCION.md).

## Documentación Entregable

- [Arquitectura, S.O.L.I.D. y Justificación de Estrategias de Comunicación](docs/ARQUITECTURA_Y_COMUNICACION.md)
- [Manual de Instalación, Ejecución y Demostración](docs/MANUAL_DE_EJECUCION.md)
- [Contrato gRPC Protocol Buffers](proto/mvts.proto)
- [Seguridad implementada y verificación](docs/SEGURIDAD_IMPLEMENTADA.md)
