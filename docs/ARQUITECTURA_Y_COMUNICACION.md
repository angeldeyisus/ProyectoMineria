# MVTS — Map View Traffic System (Minera)
## Documentación Arquitectónica, Principios S.O.L.I.D. y Justificación de Estrategias de Comunicación Distribuida

---

## 1. Resumen Ejecutivo y Contexto del Caso de Estudio

**MVTS (Map View Traffic System)** es un sistema distribuido diseñado para una operación minera a cielo abierto con el propósito de monitorear y controlar en tiempo real el tránsito de camiones de acarreo de material, gestionar los semáforos ubicados en las intersecciones críticas de la mina, detectar y registrar congestiones vehiculares junto con sus condiciones de ocurrencia, y proveer reportes gerenciales históricos y descargables de producción de material y embotellamientos.

El sistema se diseñó y construyó respetando fielmente:
1. El **Diagrama de Componentes** propuesto (Capa de Presentación, 4 componentes independientes en la Capa de Lógica Backend MVTS y Repositorio de Datos).
2. El **Diagrama de Despliegue** propuesto (5 nodos distribuidos: Dispositivo a Bordo, Controlador de Semáforo, Centro de Control, Dispositivo Gerencial y Servidor Central MVTS).
3. La aplicación rigurosa de **5 estrategias distintas de comunicación distribuida** (`MQTT`, `Sockets TCP`, `gRPC`, `WebSockets` y `REST/HTTP`), respetando los principios de cada protocolo y justificando su elección en cada enlace.
4. Los principios de diseño orientado a objetos **S.O.L.I.D.** y la arquitectura hexagonal (Puertos y Adaptadores).

---

## 2. Alineación con el Diseño Arquitectónico Propuesto

### 2.1 Mapeo del Diagrama de Componentes

| Componente en Diagrama UML | Proceso / Módulo Implementado | Puertos / Protocolos | Responsabilidad Principal |
| :--- | :--- | :--- | :--- |
| **Interfaz de Usuario (Mapa interactivo y Alertas)** | `src/web-servers/control-center` + `web/control-center` | HTTP `:4100`, cliente WS y REST | Mapa topográfico interactivo en tiempo real, alertas push de congestión, control remoto de semáforos y monitor de protocolos. |
| **Gestor de Vehículos** | `src/services/vehicle-manager` | MQTT Sub (`:1883`), gRPC `:50051`, REST `:3001` | Recibe telemetría GPS por MQTT, persiste posiciones, recibe reportes transaccionales de entrega de material por gRPC y responde consultas REST de ubicación. |
| **Gestor de Semáforos** | `src/services/traffic-light-manager` | TCP Server `:4000`, gRPC `:50052`, REST `:3002`, MQTT Pub | Mantiene enlaces TCP bidireccionales con controladores de campo, ejecuta órdenes remotas de cambio de luz y audita transiciones en BD. |
| **Motor de Congestiones y Alertas** | `src/services/congestion-engine` | MQTT Sub, WS + REST `:3003`, gRPC Client (`:50052`) | Analiza tráfico en tiempo real con estrategias OCP, guarda historial de congestiones con condiciones y dispara notificaciones push vía WebSockets. |
| **Generador de Reportes** | `src/services/report-generator` | REST `:3004`, gRPC Client (`:50051`, `:50052`) | Calcula reportes gerenciales de material (día, semana, mes) y congestiones (análisis preventivo), con exportación CSV/JSON. |
| **Base de Datos (Historial, Estados y Material)** | `data/mvts.sqlite` (`src/shared/infrastructure/persistence`) | SQLite 3 en modo WAL (`busy_timeout=8000ms`) | Persistencia relacional concurrente de vehículos, historial GPS, semáforos, bitácora de luces, entregas de material y congestiones. |
| **Broker de Mensajería (Infraestructura Pub/Sub)** | `src/infrastructure-nodes/mqtt-broker` | MQTT TCP `:1883` | Intermediario desacoplado de eventos en tiempo real entre dispositivos móviles y servicios del backend. |

### 2.2 Mapeo del Diagrama de Despliegue

| Nodo de Despliegue UML | Artefacto Implementado | Red / Enlace Modelado | Estrategia de Comunicación |
| :--- | :--- | :--- | :--- |
| **Dispositivo a Bordo (Vehículo)** | `src/simulators/vehicle-onboard` (*App de Rastreo y Captura de Material*) | Red Inalámbrica de la Mina (LTE/Radio) | **MQTT** (telemetría GPS continua) + **gRPC** (entrega transaccional de material en punto final). |
| **Controlador de Semáforo** | `src/simulators/traffic-light-controller` (*Firmware de Sensores y Actuadores*) | Red Inalámbrica (Wi-Fi/Radio) | **Sockets TCP puros** (protocolo bidireccional delimitado por tramas NDJSON con Handshake, Heartbeat y `COMMAND_ACK`). |
| **Centro de Control (PC Operador)** | `src/web-servers/control-center` (*Navegador Web / Dashboard en vivo*) | Red Local (LAN Ethernet - TCP/IP) | **WebSockets** (mapa en vivo y alertas push) + **REST/HTTP** (consultas y órdenes de cambio de semáforo). |
| **Dispositivo Gerencial** | `src/web-servers/managerial-viewer` (*Navegador Web / Visor de Reportes*) | Red Local o Wi-Fi (HTTP/TCP) | **REST/HTTP** (consulta filtrada y descarga de reportes CSV/JSON). |
| **Servidor Central MVTS (Site de la Mina)** | Broker MQTT + 4 Microservicios + SQLite WAL | Red Interna del Site (Loopback/LAN) | **MQTT** (bus de eventos interno) + **gRPC** (llamadas RPC tipadas entre servicios). |

### 2.3 Diagrama de Arquitectura Distribuida y Flujos de Comunicación

```mermaid
flowchart LR
  subgraph Campo["Nodos de Campo (Mina)"]
    V["Dispositivo a Bordo (Vehículos CAM-01..06)"]
    TL["Controladores de Semáforo (SEM-01..05)"]
  end

  subgraph Site["Servidor Central MVTS (Site de la Mina)"]
    MQTT["Broker MQTT (:1883)"]
    VM["Gestor de Vehículos<br/>REST :3001 · gRPC :50051"]
    TLM["Gestor de Semáforos<br/>TCP :4000 · REST :3002 · gRPC :50052"]
    CE["Motor de Congestiones y Alertas<br/>WS & REST :3003"]
    RG["Generador de Reportes<br/>REST :3004"]
    DB[("Base de Datos SQLite WAL<br/>Historial, Estados y Material")]
  end

  subgraph Usuarios["Nodos de Presentación"]
    OP["Centro de Control (PC Operador :4100)"]
    MG["Dispositivo Gerencial (Visor Reportes :4200)"]
  end

  V -- "MQTT QoS 0 (Telemetría GPS + LWT)" --> MQTT
  V -- "gRPC ReportMaterialDelivery" --> VM
  TL <-- "Sockets TCP (HELLO, STATE_REPORT, SET_STATE, ACK)" --> TLM

  MQTT -- "Sub telemetría" --> VM
  VM -- "Pub eventos vehículos/entregas" --> MQTT
  TLM -- "Pub estado semáforos (Retain)" --> MQTT
  MQTT -- "Sub eventos tiempo real" --> CE

  CE -- "gRPC ChangeLightState" --> TLM
  RG -- "gRPC Snapshots en vivo" --> VM
  RG -- "gRPC Snapshots en vivo" --> TLM

  VM --> DB
  TLM --> DB
  CE --> DB
  RG --> DB

  CE <-- "WebSocket Full-Duplex (Mapa + Alertas Push)" --> OP
  OP -- "REST GET /api/vehicles" --> VM
  OP -- "REST PUT /api/traffic-lights/:id/state" --> TLM
  MG -- "REST HTTP (Reportes y Descarga CSV/JSON)" --> RG
```

---

## 3. Justificación Técnica de las 5 Estrategias de Comunicación

Uno de los pilares del proyecto es que **ninguna estrategia se eligió por conveniencia uniforme**, sino atendiendo a las características de red, frecuencia, acoplamiento, latencia y confiabilidad requeridas por cada interacción del caso de estudio minero.

### 3.1 Estrategia 1: Publicación / Suscripción (Pub/Sub) mediante MQTT
- **Dónde se aplica**:
  - `Dispositivo a Bordo (Vehículo)` → `Broker MQTT (:1883)` → `Gestor de Vehículos` (tópico `mvts/vehicles/{id}/telemetry`).
  - Difusión interna de eventos de dominio (`mvts/events/vehicles/updated`, `mvts/events/traffic-lights/updated`, `mvts/events/congestions/detected`, `mvts/events/deliveries/recorded`).
- **Principios del protocolo respetados**:
  - **Desacoplamiento espacio-temporal y de sincronización**: Los camiones no conocen IP ni disponibilidad de los consumidores (`Gestor de Vehículos`, `Motor de Congestiones`). Pueden integrarse nuevos suscriptores (p. ej. mantenimiento predictivo) sin modificar el firmware del camión.
  - **Jerarquía semántica de tópicos y comodines (`+`)**: Los consumidores se suscriben a `mvts/vehicles/+/telemetry`.
  - **Calidad de Servicio (QoS) diferenciada**:
    - `QoS 0` (*at-most-once*) para pings GPS cada ~900 ms: si un paquete se pierde en un punto ciego LTE/Radio de la mina, el siguiente llega en menos de un segundo, evitando retransmisiones innecesarias y sobrecarga en la red inalámbrica.
    - `QoS 1` (*at-least-once*) para eventos críticos de cambio de semáforo, congestiones y entregas de material.
  - **Mensajes Retenidos (`retain: true`)**: El último estado de cada semáforo queda retenido en el broker, de modo que cualquier vehículo o servicio que se conecte tarde conoce inmediatamente el color actual de los semáforos sin esperar el siguiente ciclo.
  - **Last Will and Testament (LWT)**: Cada vehículo registra un testamento en `mvts/vehicles/{id}/status` con payload `OFFLINE`; si un camión pierde abruptamente conectividad en la mina, el broker notifica automáticamente al `Gestor de Vehículos`.
- **Justificación frente a alternativas**: Usar REST/HTTP para telemetría GPS cada segundo multiplicaría la sobrecarga de cabeceras TCP/HTTP y acoplaría al vehículo directamente al servidor central.

### 3.2 Estrategia 2: Sockets TCP Puros (Comunicación Directa Orientada a Conexión Full-Duplex)
- **Dónde se aplica**:
  - `Controlador de Semáforo (Firmware de Sensores y Actuadores)` ↔ `Gestor de Semáforos (:4000)`.
- **Principios del protocolo respetados**:
  - **Control explícito de entramado (*Framing*)**: TCP es un flujo continuo de bytes (*byte stream*), no de mensajes. `TcpFrameDecoder` (`src/shared/protocols/TcpProtocol.ts`) utiliza tramas delimitadas por `\n` (NDJSON) con buffer persistente para ensamblar paquetes fragmentados y separar tramas coalescidas sin pérdida de datos.
  - **Handshake de registro (`HELLO` / `WELCOME`)**: Identifica inequívocamente el controlador (`SEM-01`..`SEM-05`) y su versión de firmware al abrir la sesión.
  - **Keepalive a nivel de aplicación (`HEARTBEAT` / `HEARTBEAT_ACK`)**: Detecta oportunamente enlaces Wi-Fi/Radio caídos en campo y marca el semáforo como desconectado.
  - **Comandos deterministas con correlación (`SET_STATE` → `COMMAND_ACK`)**: Cada orden de cambio de luz incluye un `commandId` único y espera un `COMMAND_ACK` del actuador con timeout controlado (3s), garantizando que el operador sepa si el hardware físico realmente conmutó la luz.
  - **`TCP_NODELAY` (`socket.setNoDelay(true)`)**: Desactiva el algoritmo de Nagle para eliminar latencia artificial al enviar comandos urgentes de cambio de luz.
- **Justificación frente a alternativas**: Los controladores industriales embebidos suelen operar sobre sockets TCP ligeros con mínimo consumo de memoria y latencia determinista. Frente a UDP, un comando de cambio de luz en una intersección de camiones de 300 toneladas **no puede perderse ni llegar desordenado**, por lo que la entrega garantizada y ordenada de TCP es obligatoria.

### 3.3 Estrategia 3: gRPC (RPC Binario sobre HTTP/2 con Protocol Buffers)
- **Dónde se aplica**:
  - `Dispositivo a Bordo (Vehículo)` → `Gestor de Vehículos (:50051)` mediante `VehicleDeliveryService.ReportMaterialDelivery` al llegar al punto final (Planta Chancadora o Botadero Este).
  - `Motor de Congestiones / Gateway WS` → `Gestor de Semáforos (:50052)` mediante `TrafficLightControlService.ChangeLightState`.
  - `Generador de Reportes` → `Gestor de Vehículos (:50051)` y `Gestor de Semáforos (:50052)` mediante `GetFleetSnapshot` y `GetTrafficLightsSnapshot`.
- **Principios del protocolo respetados**:
  - **Contrato estricto e independiente del lenguaje (`proto/mvts.proto`)**: Define `enum MaterialType`, `enum LightColor`, `enum ControlMode` y mensajes fuertemente tipados; impide errores silenciosos de formato (como reportar un tipo de material inexistente o toneladas negativas).
  - **Serialización binaria compacta (Protobuf) y multiplexación sobre HTTP/2**: Baja latencia y menor consumo de ancho de banda que JSON en llamadas internas frecuentes y en la red LTE minera.
  - **Códigos de estado semánticos y Deadlines**: Usa `INVALID_ARGUMENT`, `NOT_FOUND`, `INTERNAL` y plazos de espera explícitos (`deadline`) para evitar bloqueos en cascada.
- **Justificación frente a alternativas**: A diferencia de la telemetría GPS (donde perder un punto es tolerable vía MQTT QoS 0), el reporte de **cantidad y tipo de material transportado** impacta directamente la contabilidad gerencial diaria/semanal/mensual y requiere una respuesta transaccional confirmada (`MaterialDeliveryResponse.accepted`). Asimismo, para llamadas internas microservicio-a-microservicio, gRPC ofrece tipado estricto y mayor rendimiento que REST/JSON.

### 3.4 Estrategia 4: WebSockets (Canal Persistente Full-Duplex para Tiempo Real en Navegador)
- **Dónde se aplica**:
  - `Motor de Congestiones y Alertas (:3003/ws)` ↔ `Centro de Control (PC Operador :4100)`.
- **Principios del protocolo respetados**:
  - **Comunicación bidireccional real sobre una sola conexión TCP persistente**: Permite que el servidor **inicie el envío (Push)** inmediatamente cuando se detecta una congestión (`CONGESTION_ALERT` — *"Dispara notificación de tráfico"*), cuando un camión avanza (`VEHICLE_UPDATE`) o cuando un semáforo cambia (`TRAFFIC_LIGHT_UPDATE`), sin necesidad de que el navegador haga *polling*.
  - **Hidratación inicial atómica (`SNAPSHOT`)**: Al conectarse, el operador recibe topología, vehículos, semáforos, congestiones activas y entregas recientes en un solo mensaje.
  - **Resiliencia con reconexión automática**: Si el servidor se reinicia o la LAN se interrumpe brevemente, el cliente restablece la sesión automáticamente.
- **Justificación frente a alternativas**: El *HTTP polling* cada segundo desperdicia recursos y retrasa la advertencia de congestión. Frente a SSE (*Server-Sent Events*), que es estrictamente unidireccional (servidor → cliente), WebSockets permite además el envío inmediato de órdenes de control desde el mismo canal persistente (`OVERRIDE_TRAFFIC_LIGHT`).

### 3.5 Estrategia 5: REST / HTTP (Arquitectura Cliente-Servidor Sin Estado)
- **Dónde se aplica**:
  - `Dispositivo Gerencial (:4200)` → `Generador de Reportes (:3004)`: consulta de reportes por día/semana/mes y descarga de archivos (`CSV` / `JSON`).
  - `Centro de Control (:4100)` → `Gestor de Vehículos (:3001)` (`GET /api/vehicles` — *"Solicita ubicación de camiones"*), `Gestor de Semáforos (:3002)` (`PUT /api/traffic-lights/:id/state` — *"Manda orden de cambio de luz"*) y `Motor de Congestiones (:3003)` (`PATCH /api/congestions/:id/resolve`).
- **Principios del protocolo respetados**:
  - **Orientación a recursos y semántica de verbos HTTP**: `GET` (idempotente y seguro para lecturas/reportes), `PUT` (actualización determinista del estado/modo de un semáforo), `PATCH` (cambio parcial de estado de congestión a resuelta).
  - **Sin estado (*Stateless*)**: Cada petición contiene toda la información necesaria (filtros `period=day|week|month`, `material`, `severity`, `format=csv|json`), facilitando caché, auditoría y escalado horizontal.
  - **Negociación y descarga estándar de contenido**: Uso de `Content-Type` (`application/json`, `text/csv; charset=utf-8`) y `Content-Disposition: attachment` para descargas directas en navegadores gerenciales.
- **Justificación frente a alternativas**: Los usuarios gerenciales consultan y descargan reportes bajo demanda desde navegadores corporativos sobre HTTP/TCP; REST ofrece máxima interoperabilidad, facilidad de integración con herramientas BI/Excel y compatibilidad nativa con el modelo petición-respuesta del Diagrama de Despliegue.

### 3.6 Matriz Comparativa de Estrategias Aplicadas

| Estrategia | Modelo | Acoplamiento | Latencia | Confiabilidad | Uso en MVTS |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **MQTT** | Pub/Sub con Broker | Muy bajo (desacoplado) | Muy baja | Configurable (QoS 0/1, LWT, Retain) | Telemetría GPS vehicular y bus interno de eventos. |
| **Sockets TCP** | Punto a punto Full-Duplex | Medio (conexión directa) | Mínima | Alta (TCP + `COMMAND_ACK` explícito) | Firmware de controladores de semáforo (estado y comandos). |
| **gRPC** | RPC Síncrono HTTP/2 | Contrato estricto (`.proto`) | Muy baja | Alta (deadlines y status codes) | Reporte de carga de material en destino y llamadas entre servicios. |
| **WebSockets** | Full-Duplex Persistente | Sesión activa cliente-servidor | Muy baja | Alta sobre TCP + reconexión | Mapa interactivo en vivo y notificaciones push de congestión. |
| **REST / HTTP** | Petición-Respuesta Stateless | Bajo (interfaz uniforme) | Baja/Media | Alta (códigos HTTP estándar) | Consultas iniciales, comandos explícitos y descarga de reportes gerenciales. |

---

## 4. Aplicación de los Principios de Diseño S.O.L.I.D.

El código fuente implementa los 5 principios S.O.L.I.D. tanto a nivel macro-arquitectónico (microservicios) como a nivel de clases e interfaces en TypeScript estricto:

### 4.1 S — Single Responsibility Principle (Principio de Responsabilidad Única)
Cada servicio y clase tiene una única razón para cambiar:
- En `vehicle-manager`: `VehicleTrackingService` gestiona únicamente telemetría GPS y posición actual, mientras `MaterialDeliveryService` gestiona exclusivamente la validación y persistencia de entregas de material.
- En `shared/protocols/TcpProtocol.ts`: `TcpFrameDecoder` tiene como única responsabilidad ensamblar tramas del flujo de bytes TCP, separada completamente de la lógica de negocio del semáforo (`TrafficLightControlService`).
- En `report-generator`: la agrupación temporal (`PeriodStrategies.ts`), el formateo de exportación (`ReportExporters.ts`) y la orquestación de reportes (`ReportGenerationService.ts`) viven en módulos separados.

### 4.2 O — Open/Closed Principle (Principio Abierto/Cerrado)
El software está abierto a extensión y cerrado a modificación mediante el patrón **Strategy**:
- **Detección de congestiones** (`ICongestionDetectionStrategy`): `CongestionAnalysisService` itera sobre una lista inyectada de estrategias (`RedLightQueueStrategy`, `ZoneSpeedClusterStrategy`). Incorporar una regla nueva (p. ej. `WeatherVisibilityStrategy`) solo requiere crear una nueva clase e inyectarla en `main.ts` sin modificar el servicio de análisis.
- **Agrupación temporal de reportes** (`IPeriodGroupingStrategy`): `DailyPeriodStrategy`, `WeeklyPeriodStrategy` y `MonthlyPeriodStrategy` permiten agregar nuevos periodos (trimestral/anual) sin tocar `ReportGenerationService`.
- **Exportadores de reportes** (`IReportExporter`): `JsonReportExporter` y `CsvReportExporter` permiten añadir exportación a PDF/XLSX sin modificar la lógica de generación.

### 4.3 L — Liskov Substitution Principle (Principio de Sustitución de Liskov)
Toda implementación concreta de un puerto o estrategia es completamente intercambiable sin alterar invariantes:
- `SqliteVehicleRepository`, `SqliteTrafficLightRepository`, `SqliteMaterialDeliveryRepository` y `SqliteCongestionRepository` pueden sustituirse por implementaciones `InMemory*` (verificadas en `tests/unit/*.test.ts`) sin cambiar una sola línea de los servicios de aplicación.
- Cualquier `ICongestionDetectionStrategy` o `IReportExporter` cumple estrictamente los contratos de entrada y salida de su interfaz base.

### 4.4 I — Interface Segregation Principle (Principio de Segregación de Interfaces)
Los puertos de dominio en `src/shared/domain/ports/` están segregados por rol en lugar de interfaces monolíticas:
- `IVehicleReader` vs. `IVehicleWriter`
- `ITrafficLightReader` vs. `ITrafficLightWriter`
- `IDeliveryRecorder` (usado por `Gestor de Vehículos`) vs. `IDeliveryQueryReader` (usado por `Generador de Reportes`)
- `ICongestionWriter` vs. `ICongestionReader`
- `IMessagePublisher` vs. `IMessageSubscriber`

De este modo, el `Generador de Reportes` únicamente recibe permisos de lectura (`IDeliveryQueryReader` e `ICongestionReader`) y jamás depende de métodos de escritura.

### 4.5 D — Dependency Inversion Principle (Principio de Inversión de Dependencias)
Los módulos de alto nivel (`application/`) dependen exclusivamente de abstracciones (`domain/ports` y `domain/`), nunca de detalles de infraestructura (`node:sqlite`, `mqtt`, `node:net`, `ws`, `@grpc/grpc-js`):
- `TrafficLightControlService` depende de `ITrafficLightActuatorGateway`, no de `TcpTrafficLightServer`.
- `CongestionAnalysisService` depende de `IRealtimeNotificationGateway`, no de `WebSocketGateway`.
- El ensamblaje de implementaciones concretas ocurre únicamente en el **Composition Root** (`main.ts`) de cada microservicio mediante inyección por constructor.

---

## 5. Buenas Prácticas de Codificación y Calidad

- **TypeScript en modo estricto (`strict: true`)**: Activadas `noImplicitAny`, `strictNullChecks`, `noUnusedLocals`, `noUnusedParameters` y `noImplicitReturns`.
- **Validación en bordes de sistema**: Validación de colores (`isValidTrafficLightColor`), modos (`isValidControlMode`), tipos de material (`isValidMaterialType`), cantidades positivas y tramas TCP malformadas.
- **Concurrencia segura en base de datos**: SQLite configurado con `PRAGMA journal_mode = WAL`, `busy_timeout = 8000` e índices sobre columnas de consulta frecuente (`delivered_at`, `material_type`, `status`, `zone`).
- **Apagado ordenado (*Graceful Shutdown*)**: Todos los servicios manejan `SIGINT`/`SIGTERM` cerrando servidores gRPC, sockets TCP, WebSockets, clientes MQTT y conexiones SQLite ordenadamente.
- **Pruebas automatizadas**: Suite de pruebas unitarias (validando SOLID con dobles en memoria) y prueba de integración distribuida End-to-End (`tests/integration/DistributedFlow.test.ts`) que ejercita las 5 estrategias de comunicación sobre puertos reales.
