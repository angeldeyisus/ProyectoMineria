# Seguridad en el Canal MQTT — MVTS Minera

**Responsable:** David Duarte Esquer (`davidduarte228615-del`)

## 1. Alcance e Implementación Real

La protección del canal Pub/Sub MQTT se implementó respetando el contrato común de seguridad (`src/shared/security/SecurityConfig.ts`, `src/shared/security/SecurityPolicy.ts`, `src/shared/security/TlsPeerIdentity.ts`) y la arquitectura hexagonal existente:

### 1.1 Broker MQTT (`src/infrastructure-nodes/mqtt-broker/main.ts`)
- **Modo `secure` (`MVTS_SECURITY_MODE=secure`)**:
  - **Transporte cifrado con mTLS (`tls.createServer`)**: exige `requestCert: true`, `rejectUnauthorized: true` y versión mínima `TLSv1.2`, cargando el material criptográfico verificado de `mqtt-broker` (`ca.crt`, `mqtt-broker.crt`, `mqtt-broker.key`).
  - **Autenticación por certificado X.509 (`authenticate`)**: verifica que el socket sea `tls.TLSSocket` y extrae el `CN` únicamente después de la validación de cadena mediante `getVerifiedPeerIdentity`. El `clientId` declarado en el paquete `CONNECT` nunca sustituye a la identidad verificada del certificado.
  - **Identidades permitidas en MQTT**: vehículos (`CAM-01`..`CAM-06`) y microservicios (`vehicle-manager`, `traffic-light-manager`, `congestion-engine`, `report-generator`). Identidades ajenas al canal MQTT (p. ej. controladores `SEM-01`..`SEM-05` o certificados desconocidos) son rechazadas con código MQTT `5` (*Not authorized*).
  - **Validación de LWT en `CONNECT`**: si el cliente registra un *Last Will and Testament*, el broker valida `mayPublishMqtt(identity, will.topic)` antes de aceptar la sesión.
  - **Autorización por tópico (`authorizePublish`, `authorizeSubscribe`, `authorizeForward`)**:
    - Cada vehículo solo publica en `mvts/vehicles/{suId}/telemetry` y `mvts/vehicles/{suId}/status`, y solo se suscribe a `mvts/events/traffic-lights/updated`.
    - Cada microservicio solo publica y se suscribe a los tópicos estrictos definidos en `SecurityPolicy.ts`; se bloquean comodines globales (`#`, `mvts/vehicles/#`) y tópicos internos `$SYS/`.
    - Las suscripciones no autorizadas se rechazan con `SUBACK 0x80` (`128`) y las publicaciones no autorizadas se bloquean cerrando la sesión infractora.
  - **Límite de tamaño de trama**: se rechazan publicaciones cuyo payload exceda `64 KB`.
- **Modo `demo` (`MVTS_SECURITY_MODE=demo`)**: conserva transporte TCP plano para compatibilidad con la demo sin certificados y la prueba End-to-End existente.

### 1.2 Adaptador y Clientes MQTT (`src/shared/infrastructure/messaging/MqttAdapter.ts`)
- `MqttAdapter` acepta `MqttSecurityContext` (`identity` + `security`).
- En modo `secure`, `resolveMqttConnectionTarget` valida los certificados del cliente (`readIdentityMaterials`), cambia automáticamente el esquema de `mqtt://` a `mqtts://` y configura `ca`, `cert`, `key` y `rejectUnauthorized: true`.
- Conserva **QoS 0** (telemetría GPS), **QoS 1** (eventos críticos y LWT), **`retain: true`** (estado actual de semáforos), **LWT** (`mvts/vehicles/{id}/status` → `OFFLINE`) y **reconexión automática** (`reconnectPeriod`).
- Detecta rechazos `SUBACK 0x80` en `subscribe()` y detiene intentos de reconexión cuando falla el enlace inicial por autenticación/TLS.
- Se actualizaron los productores y consumidores autorizados:
  - `src/services/vehicle-manager/main.ts` (`vehicle-manager`)
  - `src/services/traffic-light-manager/main.ts` (`traffic-light-manager`)
  - `src/services/congestion-engine/main.ts` (`congestion-engine`)
  - `src/services/report-generator/main.ts` (`report-generator`)
  - `src/simulators/vehicle-onboard/HaulTruckAgent.ts` y `src/simulators/vehicle-onboard/main.ts` (`CAM-01`..`CAM-06`)

### 1.3 Validación de Entradas (`src/shared/infrastructure/messaging/MqttPayloadValidator.ts`)
- Validación estricta de JSON y tipos en los consumidores MQTT (`vehicle-manager`, `congestion-engine`, `HaulTruckAgent`).
- Vinculación explícita entre el tópico y el cuerpo en telemetría vehicular (`mvts/vehicles/{id}/telemetry` exige `payload.vehicleId === id`), evitando suplantación de otro camión dentro del JSON.

## 2. Simulación Local vs. Despliegue Conceptual

- **Simulación local (1 PC)**: los procesos del broker MQTT, los 4 microservicios y los 6 camiones simulados ejecutan en la misma máquina usando `127.0.0.1:1883` y un directorio común `certs/` generado por `npm run security:setup`.
- **Despliegue conceptual en mina**: cada dispositivo a bordo (`CAM-01`..`CAM-06`) reside en la cabina del camión sobre red inalámbrica LTE/Radio y almacena únicamente la CA y su propio par `(CAM-xx.crt, CAM-xx.key)`, mientras que el broker `mqtt-broker` y los microservicios residen en la red interna del Servidor Central MVTS.

## 3. Evidencia de Pruebas

- `tests/unit/MqttSecurityValidation.test.ts`: validación de esquema de telemetría/eventos, rechazo de suplantación `vehicleId` vs. tópico y resolución de destino `mqtt://` vs. `mqtts://`.
- `tests/integration/MqttSecurity.test.ts`: pruebas sobre sockets reales con CA y certificados generados por `scripts/setup-security.cjs` verificando rechazo sin mTLS/CA válida, rechazo de `SEM-01` y LWT ajeno, telemetría QoS 0, eventos QoS 1 + `retain`, disparo real de LWT, rechazo de publicaciones/suscripciones ajenas (`SUBACK 0x80`) y reconexión automática segura tras reinicio del broker.
