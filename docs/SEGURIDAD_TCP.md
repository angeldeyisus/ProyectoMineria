# Seguridad en el Canal TCP de Semáforos — MVTS Minera

**Responsable:** Shen (`shenru9`)

## 1. Justificación del Protocolo y Alcance

El canal entre los **Controladores de Semáforo** (`SEM-01`..`SEM-05`) y el **Gestor de Semáforos** (`traffic-light-manager`, puerto `:4000`) utiliza sockets TCP con tramas NDJSON delimitadas por `\n`, handshake (`HELLO` / `WELCOME`), keepalive (`HEARTBEAT` / `HEARTBEAT_ACK`) y confirmación determinista de órdenes (`SET_STATE` / `SET_MODE` → `COMMAND_ACK`). En una operación minera, un comando de cambio de luz hacia una intersección crítica no puede perderse ni llegar desordenado, y el enlace debe impedir que un nodo no autorizado inyecte estados falsos o intercepte/falsifique confirmaciones `COMMAND_ACK`.

La protección del canal se implementó siguiendo el contrato común (`src/shared/security/SecurityConfig.ts`, `src/shared/security/SecurityPolicy.ts`, `src/shared/security/TlsPeerIdentity.ts`) sin romper el handshake, los heartbeats ni la compatibilidad con el modo `demo`.

## 2. Medidas de Seguridad Implementadas

### 2.1 Protocolo y Validación de Entradas (`src/shared/protocols/TcpProtocol.ts`)
- **Límite de tamaño de trama (`MAX_TCP_FRAME_BYTES = 16 KB`)**: `TcpFrameDecoder` rechaza líneas o buffers incompletos que excedan el máximo permitido para evitar agotamiento de memoria.
- **Validación estructural del sobre (`validateTcpFrameEnvelope`)**: verifica que `type` pertenezca a `VALID_TCP_FRAME_TYPES`, `controllerId` sea una cadena no vacía acotada, `seq` sea un entero no negativo, `timestamp` sea una cadena válida y `payload` sea un objeto JSON no nulo.
- **Validación estricta de payloads**: `validateHelloPayload`, `validateStateReportPayload`, `validateSetStatePayload`, `validateSetModePayload`, `validateCommandAckPayload` y `validateHeartbeatPayload` verifican tipos, rangos (`queuedVehiclesSensor` entero `0..1000`, longitudes máximas) y enumeraciones de dominio (`GREEN|YELLOW|RED`, `AUTO|MANUAL`).

### 2.2 Servidor TCP/TLS del Gestor de Semáforos (`src/services/traffic-light-manager/infrastructure/TcpTrafficLightServer.ts`)
- **Cifrado y autenticación mutua (mTLS en `MVTS_SECURITY_MODE=secure`)**:
  - Carga el material criptográfico de `traffic-light-manager` mediante `readIdentityMaterials` (falla de forma cerrada si falta o es inválido, sin degradar a TCP plano).
  - Crea un servidor TLS (`tls.createServer`) con `requestCert: true`, `rejectUnauthorized: true` y `minVersion: 'TLSv1.2'`.
  - Extrae la identidad verificada por cadena X.509 con `getVerifiedPeerIdentity` y exige `isControllerIdentity(peerIdentity)` antes de aceptar la sesión; rechaza identidades no controladoras (como `CAM-01`) con `UNAUTHORIZED_PEER`.
- **Vinculación estricta de identidad y sesión (`controllerId`)**:
  - Exige que la primera trama sea `HELLO` dentro de `handshakeTimeoutMs` (`5000 ms`) y rechaza tramas previas (`HANDSHAKE_REQUIRED`) o `HELLO` duplicados (`DUPLICATE_HELLO`).
  - Verifica `mayConnectController(verifiedPeerIdentity, frame.controllerId)` en `HELLO`; si el certificado corresponde a `SEM-01` y la trama declara `SEM-02`, rechaza con `IDENTITY_MISMATCH` y destruye el socket.
  - Impide sesiones simultáneas duplicadas para un mismo `controllerId` (`CONTROLLER_ALREADY_CONNECTED`).
  - En cada trama posterior (`STATE_REPORT`, `HEARTBEAT`, `COMMAND_ACK`), valida que `frame.controllerId` coincida exactamente con la sesión autenticada (`CONTROLLER_ID_MISMATCH`) y que el tipo de trama sea válido en dirección controlador → servidor.
- **Protección de comandos y `COMMAND_ACK`**:
  - Cada comando pendiente en `pendingCommands` almacena tanto `controllerId` como la referencia exacta al `socket` emisor.
  - Si un controlador o conexión distinta intenta responder un `COMMAND_ACK` con un `commandId` ajeno, el servidor rechaza con `UNAUTHORIZED_COMMAND_ACK`, destruye el socket infractor y mantiene intacta la espera de la sesión legítima.
  - Al cerrarse un socket, los comandos pendientes ligados a esa conexión se resuelven inmediatamente como no confirmados sin quedar colgados ni reutilizarse en reconexiones.
- **Protección contra repetición, inundación y enlaces muertos**:
  - Exige secuencia estrictamente creciente por sesión (`frame.seq > lastClientSeq`, rechazando `INVALID_SEQUENCE`).
  - Aplica límite de conexiones concurrentes (`maxConnections`), límite de tramas por ventana (`maxFramesPerWindow` / `rateWindowMs`), límite de comandos pendientes por controlador y timeout de inactividad/heartbeat (`heartbeatTimeoutMs`).
- **Modo `demo` (`MVTS_SECURITY_MODE=demo`)**: conserva transporte TCP plano (`net.createServer`) con advertencia explícita para compatibilidad con la prueba E2E existente, manteniendo las validaciones de protocolo, secuencia y vinculación de sesión.

### 2.3 Controlador Simulado (`src/simulators/traffic-light-controller/TrafficLightFirmware.ts`)
- En modo `secure`, valida al iniciar (`start()`) su identidad `SEM-xx` con `readIdentityMaterials` y se conecta mediante `tls.connect` con `rejectUnauthorized: true` y `minVersion: 'TLSv1.2'`.
- **Verificación de identidad del servidor**: además de validar el host/IP contra los SAN mediante `tls.checkServerIdentity`, exige que el `CN` del certificado del servidor coincida con `traffic-light-manager` (o `expectedServerIdentity`), impidiendo que otro certificado emitido por la misma CA (como `CAM-01`) suplante al gestor.
- Valida que las tramas entrantes coincidan con su propio `controllerId`, tengan secuencia creciente (`frame.seq > lastServerSeq`), respeten el orden `WELCOME` antes de comandos y pasen `validateSetStatePayload` / `validateSetModePayload`; ante payloads inválidos responde `COMMAND_ACK` con `accepted: false` sin mutar el estado físico simulado.
- En `src/services/traffic-light-manager/main.ts` y `src/simulators/traffic-light-controller/main.ts` se inyecta `config.security` (y `MVTS_LIGHT_TCP_HOST` opcional en el simulador para pruebas en hosts separados).

## 3. Simulación Local vs. Despliegue Conceptual

- **Simulación local (1 PC)**: el proceso `Gestor-Semaforos` y el proceso `Sim-Semaforos-TCP` (`SEM-01`..`SEM-05`) corren en el mismo equipo comunicándose por `127.0.0.1:4000` usando el directorio `certs/` generado por `npm run security:setup`.
- **Despliegue conceptual en mina**: cada controlador físico (`SEM-01`..`SEM-05`) se ubica en la intersección correspondiente conectado por red inalámbrica Wi-Fi/Radio portando únicamente `ca.crt` y su par `(SEM-xx.crt, SEM-xx.key)`, mientras el servidor TCP mTLS de `traffic-light-manager` reside en el Servidor Central MVTS con `traffic-light-manager.crt/.key`.

## 4. Evidencia de Pruebas

- `tests/unit/TcpProtocol.test.ts`: pruebas de ensamblado/fragmentación, coalescencia, rechazo de campos faltantes, tipos desconocidos, secuencias negativas, límites máximos de bytes y validación de payloads (`HELLO`, `STATE_REPORT`, `SET_STATE`, `SET_MODE`, `COMMAND_ACK`).
- `tests/integration/TcpTrafficLightSecurity.test.ts`: pruebas sobre sockets TLS/TCP reales con CA y certificados generados por `scripts/setup-security.cjs` demostrando:
  - Flujo autorizado en modo `secure` (`HELLO`/`WELCOME`, `HEARTBEAT`, `STATE_REPORT`, `SET_STATE` → `COMMAND_ACK`, `SET_MODE` → `COMMAND_ACK`).
  - Rechazo de conexiones sin TLS, sin certificado cliente, con certificado autofirmado ajeno a la CA y con certificado de identidad no controladora (`CAM-01`).
  - Rechazo de suplantación de identidad (`SEM-01` declarando `controllerId: 'SEM-02'` en `HELLO` o en `STATE_REPORT`).
  - Rechazo de `COMMAND_ACK` cruzado entre controladores/conexiones (`SEM-01` intentando confirmar un `commandId` de `SEM-02`), sesiones duplicadas, tramas previas a `HELLO` y secuencias repetidas.
  - Rechazo por parte del firmware ante servidor TLS con `CN` distinto (`CAM-01`) y ante comandos con payload o `controllerId` inválido.
  - Falla cerrada al iniciar en modo `secure` sin materiales criptográficos.
