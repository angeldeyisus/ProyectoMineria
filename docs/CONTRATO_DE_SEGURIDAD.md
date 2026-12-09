# Contrato común de seguridad — MVTS Minera

**Responsable: Héctor. Estado: base compartida implementada; canales protegidos pendientes de integrar por los responsables.** Este documento es el contrato de trabajo para MQTT, TCP, gRPC y web. La prueba E2E actual ejercita el **modo demo sin seguridad**; no constituye evidencia de que los cinco canales ya sean seguros.

## 1. Modos y arranque

| Modo | Uso | Protección actual |
| --- | --- | --- |
| `MVTS_SECURITY_MODE=demo` (predeterminado) | Pruebas existentes y simulación **solo en red confiable**. El orquestador requiere además `MVTS_ALLOW_INSECURE_DEMO=1`. | Ninguna: los servicios actuales abren puertos sin TLS/autenticación. Se emite una advertencia. |
| `MVTS_SECURITY_MODE=secure` | Objetivo de la entrega final. | El orquestador verifica CA, identidades y llave de sesión; **no inicia** hasta completar la integración y auditoría de los canales. `MVTS_SECURE_CHANNELS_READY=1` es una confirmación manual que Héctor solo habilitará al verificar el flujo E2E seguro. |

**Precaución:** `MVTS_ALLOW_INSECURE_DEMO` protege el arranque del orquestador, no sustituye un firewall. Arrancar servicios individualmente o ejecutar `npm test` todavía puede abrir puertos inseguros. No usar `demo` en una LAN no confiable.

### Generar material local (requiere OpenSSL)

```powershell
npm run security:setup
```

En Windows se detecta OpenSSL de Git for Windows; en Linux/macOS se usa `openssl` del PATH. Si está instalado en otra ruta, indicar `OPENSSL_BIN`. Se crea `certs/` con una CA de demostración, certificado y llave privada por dispositivo/servicio y una llave aleatoria `web-session.key`. Los certificados duran **30 días**, se generan solo si `certs/` no existe y no se versionan. No reutilizarlos fuera del ejercicio; ante pérdida/caducidad, regenerar en un entorno controlado y redistribuir la nueva CA a los dispositivos autorizados. Nunca guardar llaves privadas, cookies, tokens ni archivos de sesión en Git.

Si el servidor se visitará desde otra máquina, **antes de generar** el material configura `MVTS_CERT_DNS` (nombres DNS separados por comas) o `MVTS_CERT_IPS` (IP separadas por comas) para agregar SAN válidos. El valor por defecto solo cubre `localhost` y `127.0.0.1`. El cliente debe comprobar también la **identidad esperada del servicio servidor**, no solo que el certificado esté firmado por la CA: todos los certificados de la demo tienen SAN de localhost. Distribuir la CA pública y la llave/certificado particular solo al dispositivo correspondiente.

El código central está en `src/shared/security/SecurityConfig.ts`:

- `loadSecurityConfig()` lee `MVTS_SECURITY_MODE` y `MVTS_SECURITY_DIR` (por defecto `<repo>/certs`).
- `identityPaths(config, identity)` entrega rutas de certificado y llave.
- `readIdentityMaterials(config, identity)` devuelve buffers `{ ca, cert, key }`, verificando emisor, firma, CN, correspondencia con llave privada y vigencia.
- `assertSecurityPreflight(config)` verifica todos los archivos esperados y su legibilidad antes de arrancar el conjunto.
- `getVerifiedPeerIdentity(socket)` en `TlsPeerIdentity.ts` obtiene el CN **solo** si Node.js validó el certificado par; usar esta identidad para autorización MQTT/TCP. Un cliente también debe comprobar la identidad esperada del servidor.
- `loadServiceConfig()` también expone la propiedad opcional `security`, para preservar los consumidores/tests anteriores.

En `secure`, **rechazar** conexiones con certificados desconocidos, revocados, vencidos o identidad no permitida; no usar `rejectUnauthorized: false`, ni degradar automáticamente a HTTP, MQTT o sockets en claro. La CA de desarrollo es un ejemplo de confianza para la prueba de concepto; la gestión de revocación/rotación real quedaría fuera del alcance del demo.

## 2. Identidades y permisos

Los CN permitidos son `mqtt-broker`, `vehicle-manager`, `traffic-light-manager`, `congestion-engine`, `report-generator`, `CAM-01` a `CAM-06` y `SEM-01` a `SEM-05`. **El nombre del cliente MQTT, el ID dentro de un JSON/HELLO y `requestedBy` no son credenciales.** Cada responsable debe obtener la identidad de un certificado cliente *verificado* o de una sesión web autenticada; comparar luego con la identidad declarada en la petición.

`src/shared/security/SecurityPolicy.ts` implementa estas decisiones reutilizables:

| Canal | Identidad | Permiso |
| --- | --- | --- |
| MQTT | `CAM-xx` | Publica **solo** su telemetría y estado (`LWT`); se suscribe al estado de semáforos. |
| MQTT | `vehicle-manager` | Lee telemetría/estado de vehículos; publica eventos de vehículos, entregas y traza. |
| MQTT | `traffic-light-manager` | Publica estados de semáforos y traza. |
| MQTT | `congestion-engine` | Lee eventos de vehículos, semáforos, entregas y trazas; publica eventos de congestión. |
| MQTT | `report-generator` | Publica exclusivamente trazas del reporte. |
| TCP protegido | `SEM-xx` | Conecta solo como controlador `SEM-xx`; tramas, ACK y comandos deben quedar ligados a **ese socket** y a su sesión. |
| gRPC | `CAM-xx` | `ReportMaterialDelivery` solo con `vehicle_id=CAM-xx`. |
| gRPC | `report-generator` | `GetFleetSnapshot` y `GetTrafficLightsSnapshot`; sin cambios de luces. |
| gRPC | `congestion-engine` | `ChangeLightState`; sin reportes de entregas. |
| Web | `operator` | Mapa/alertas y control de semáforos. |
| Web | `manager` | Reportes únicamente; sin comandos de actuadores. |

Toda identidad/operación no indicada se **deniega**. Para MQTT solo se permiten los filtros de suscripción expresos; `#`, `mvts/#` y patrones de alcance mayor se rechazan. El servicio web de Ángel define la autenticación del humano; `web-session.key` sirve como llave de firma local, **no** es una contraseña compartida de operador/gerente.

### Integración por propietario

- **David:** TLS + cliente autenticado en Aedes/MQTT; usar `mayPublishMqtt` y `maySubscribeMqtt` con la identidad del certificado verificado, incluyendo LWT (tópico/identidad). La instancia del broker usa el material `mqtt-broker`.
- **Shen:** servidor/firmware sobre TLS mutuo; usar `mayConnectController` tras validar certificado y `HELLO`, enlazar todos los mensajes/ACK a la sesión autenticada y limitar conexiones/tramas. No aceptar otro `controllerId` por el mismo socket.
- **Darío:** gRPC con TLS y autenticación de clientes/llamadas; aplicar `mayCallGrpc` **en el servidor** por método y, para entregas, comparar el ID de vehículo del mensaje. La conexión cifrada sola no reemplaza la autorización. Los clientes usan los materiales de su propia identidad.
- **Ángel:** HTTPS/WSS, autenticación de operador/gerencia y `mayUseWebFeature` en el servidor para rutas REST y upgrade/comandos WS; proteger cookies/sesiones, restringir orígenes y configurar URLs del navegador sin `localhost` fijo. El frontend no debe recibir llaves privadas.
- **Héctor:** integrar las ramas, confirmar que `secure` no tiene rutas de degradación, actualizar el orquestador y extender la prueba E2E para mostrar accesos correctos y rechazos reales por canal. Los diagramas UML y el informe final se hacen al final y describen **lo implementado**.

## 3. Verificación y límites

`npm run build` y `npm test` verifican el código actual: política de permisos, material generado, handshake TLS mutuo de prueba y flujos funcionales originales. **Todavía no prueban** que los cuatro adaptadores ajenos se hayan conectado a la política ni que la interfaz web esté protegida. No marcar el avance como «seguridad implementada» hasta tener una E2E segura, pruebas negativas (sin credencial, identidad equivocada, rol incorrecto) y una demostración remota.

La CA de demostración contiene su llave en el equipo de desarrollo: no representa infraestructura PKI industrial. SQLite es compartida localmente por procesos en el servidor central; no convertirla en «base distribuida» ni desplegar la misma SQLite sobre archivos de red.
