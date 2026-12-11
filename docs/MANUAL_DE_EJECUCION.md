# Manual de Instalación, Ejecución y Demostración — MVTS Minera

## 1. Requisitos Previos

- **Node.js 22.x** (incluye `node:sqlite` nativo, no requiere Docker ni instalaciones de bases de datos o brokers externos).
- **npm 10.x**.

---

## 2. Instalación y Verificación

```bash
cd mvts-minera
npm install
npm run build
npm test
```

**Modo seguro (recomendado, en PowerShell):** ejecuta `npm run security:setup` una vez
para generar `certs/` (requiere OpenSSL de Git for Windows, o `openssl` del PATH).
Si ya existe `certs/`, el comando no sobrescribe las llaves. Configura claves
distintas de al menos 12 caracteres sin guardarlas en el repositorio:

```powershell
$env:MVTS_SECURITY_MODE='secure'
$env:MVTS_OPERATOR_PASSWORD=Read-Host 'Clave del operador'
$env:MVTS_MANAGER_PASSWORD=Read-Host 'Clave de gerencia'
npm run start:all
```

En la computadora de demostración, confía temporalmente en `certs/ca.crt` para
que el navegador acepte `https://localhost:4100` y `https://localhost:4200`.
El mapa del operador usa Leaflet servido localmente y teselas de OpenStreetMap
(requieren Internet). Las rutas y posiciones son simuladas y se proyectan de
forma ilustrativa sobre un distrito minero; no corresponden a GPS ni a vías
reales. Si las teselas no cargan, los marcadores y rutas siguen disponibles.
Para utilizar otro host, indica `MVTS_CERT_DNS` o `MVTS_CERT_IPS` **antes** de
generar los certificados y `MVTS_PUBLIC_HOSTS` al arrancar. Si se requiere
otro host y ya existe el material, genera una CA nueva en un directorio nuevo
con `MVTS_SECURITY_DIR` y redistribuye solamente los certificados/llaves de
cada identidad a su dispositivo. La misma BD SQLite no debe usarse sobre
carpetas de red. Ver [seguridad implementada](SEGURIDAD_IMPLEMENTADA.md).

- `npm run build`: Verifica tipos estrictos de TypeScript y compila a `dist/`.
- `npm test`: Ejecuta las pruebas unitarias (principios SOLID y protocolo TCP) y la prueba de integración distribuida End-to-End (MQTT + TCP + gRPC + WebSocket + REST).

---

## 3. Ejecución del Sistema Distribuido

### Opción A: Arrancar todos los nodos distribuidos con un solo comando (Recomendado)

```bash
npm run start:all
```

El comando anterior utiliza el **modo seguro** si `MVTS_SECURITY_MODE=secure`
y están disponibles certificados y contraseñas. Para la demo heredada **sin**
cifrado, define `MVTS_ALLOW_INSECURE_DEMO=1`; no usarla fuera de una red confiable.

El orquestador (`src/orchestrator/start-all.ts`) lanza **9 procesos independientes del sistema operativo**, respetando el orden de dependencias:

1. **Broker MQTT** (`mqtts://localhost:1883` en modo seguro)
2. **Gestor de Vehículos** (REST `:3001`, gRPC `:50051`)
3. **Gestor de Semáforos** (TCP `:4000`, REST `:3002`, gRPC `:50052`)
4. **Motor de Congestiones y Alertas** (WebSocket `wss://localhost:3003/ws` y REST/HTTPS `:3003`)
5. **Generador de Reportes** (REST `:3004`)
6. **Controladores de Semáforo** (5 controladores TCP simulados `SEM-01`..`SEM-05`)
7. **Dispositivos a Bordo de Vehículos** (6 camiones simulados `CAM-01`..`CAM-06` con MQTT + gRPC)
8. **Centro de Control — PC Operador** (`https://localhost:4100`)
9. **Dispositivo Gerencial — Visor de Reportes** (`https://localhost:4200`)

### Opción B: Arrancar cada nodo manualmente en terminales separadas (Demo Distribuida)

Para demostrar la independencia real de procesos y tolerancia a reconexiones, abre terminales separadas y ejecuta en orden:

```bash
# Terminal 1 - Broker MQTT
npm run start:broker

# Terminal 2 - Gestor de Vehículos
npm run start:vehicles

# Terminal 3 - Gestor de Semáforos
npm run start:lights

# Terminal 4 - Motor de Congestiones y Alertas
npm run start:congestion

# Terminal 5 - Generador de Reportes
npm run start:reports

# Terminal 6 - Simuladores Controladores de Semáforo (TCP)
# (Opcional: -- --id=SEM-02 para lanzar un solo semáforo)
npm run start:sim-lights

# Terminal 7 - Simuladores Dispositivos a Bordo de Vehículos (MQTT + gRPC)
# (Opcional: -- --id=CAM-01 para lanzar un solo camión)
npm run start:sim-vehicles

# Terminal 8 - Web Centro de Control (PC Operador)
npm run start:web-operator

# Terminal 9 - Web Dispositivo Gerencial (Visor de Reportes)
npm run start:web-manager
```

---

## 4. Guía de Demostración en Vivo (Checklist de Requerimientos)

1. **Monitoreo en tiempo real de semáforos y vehículos**:
    - Abre `https://localhost:4100` (**Centro de Control**, en modo seguro).
   - Observa los 6 camiones (`CAM-01`..`CAM-06`) moviéndose en el mapa topográfico (telemetría **MQTT** → **WebSocket**) y los 5 semáforos (`SEM-01`..`SEM-05`) cambiando de color en vivo (**Sockets TCP** → **MQTT** → **WebSocket**).
   - Haz clic en cualquier camión o semáforo para inspeccionar su telemetría GPS, carga y estado.

2. **Detección automática de congestiones y notificaciones push**:
   - En el panel derecho (*Control de Semáforos*), pon `SEM-02` (**Intersección Central**) en **ROJO**.
   - En pocos segundos, 2 o más camiones que confluyen por la Intersección Central se detendrán formando cola.
   - El **Motor de Congestiones y Alertas** detectará el embotellamiento, guardará el registro con sus condiciones en SQLite y disparará automáticamente el **banner de advertencia rojo** y una tarjeta en *Alertas de Congestión* vía **WebSocket Push**.

3. **Intervención remota de semáforos desde la Estación Central**:
   - Selecciona el canal de orden deseado (*REST → Gestor Semáforos → TCP* o *WebSocket → gRPC → Gestor Semáforos → TCP*).
   - Haz clic en **🟢 Cambiar SEM-02 a VERDE** directamente en el banner de alerta o en el panel de semáforos.
   - Verifica en el *Monitor de Estrategias de Comunicación* la traza exacta (`REST/gRPC` → `TCP SET_STATE` → `ACK OK`), observa cómo los camiones retoman marcha y la congestión se resuelve automáticamente.
   - Pulsa **AUTO** en `SEM-02` para devolverlo a su ciclo temporizado normal.

4. **Reporte automático de material al llegar al punto final (gRPC)**:
   - Abre la pestaña **Entregas Material (gRPC)** en el Centro de Control.
   - Cada vez que un camión llega a *Planta Chancadora* o *Botadero Este*, envía un RPC `ReportMaterialDelivery` por **gRPC** al *Gestor de Vehículos* y aparece en vivo en el panel y en el monitor de protocolos.

5. **Reportes gerenciales (día, semana, mes) y descarga de archivos**:
    - Abre `https://localhost:4200` (**Dispositivo Gerencial**, en modo seguro).
   - Alterna entre **Por Día (24h)**, **Por Semana (7 días)** y **Por Mes (30 días)** y filtra por material (`COBRE`, `ORO`, `HIERRO`, `PLATA`, `ESTERIL`).
   - Revisa la sección **Reporte de Congestiones y Análisis Preventivo**, incluyendo los *Hallazgos y Acciones Preventivas* generados a partir de las condiciones históricas (zona crítica, semáforo en rojo, turno y pendiente).
   - Haz clic en **⬇ Descargar CSV** o **⬇ Descargar JSON** para validar la descarga directa vía HTTP/TCP.

---

## 5. Referencia Rápida de Endpoints REST

| Servicio | Método y Ruta | Descripción |
| :--- | :--- | :--- |
| Gestor Vehículos (`:3001`) | `GET /api/vehicles` | Lista de vehículos y ubicaciones actuales. |
| Gestor Vehículos (`:3001`) | `GET /api/deliveries?limit=30` | Últimas entregas de material registradas por gRPC. |
| Gestor Semáforos (`:3002`) | `GET /api/traffic-lights` | Estado y conectividad TCP de todos los semáforos. |
| Gestor Semáforos (`:3002`) | `PUT /api/traffic-lights/:id/state` | Orden manual de cambio de color (`{ color, controlMode, reason }`). |
| Gestor Semáforos (`:3002`) | `PUT /api/traffic-lights/:id/mode` | Cambia modo de operación (`AUTO` / `MANUAL`). |
| Motor Congestiones (`:3003`) | `GET /api/congestions/active` | Congestiones actualmente activas. |
| Motor Congestiones (`:3003`) | `PATCH /api/congestions/:id/resolve` | Marca manualmente una congestión como resuelta. |
| Generador Reportes (`:3004`) | `GET /api/reports/summary` | KPIs ejecutivos + estado vivo consultado por gRPC. |
| Generador Reportes (`:3004`) | `GET /api/reports/materials?period=day\|week\|month` | Reporte de material transportado por periodo y material. |
| Generador Reportes (`:3004`) | `GET /api/reports/materials/export?period=...&format=csv\|json` | Descarga del reporte de material. |
| Generador Reportes (`:3004`) | `GET /api/reports/congestions?period=day\|week\|month` | Reporte de congestiones y condiciones preventivas. |
| Generador Reportes (`:3004`) | `GET /api/reports/congestions/export?period=...&format=csv\|json` | Descarga del reporte de congestiones. |
