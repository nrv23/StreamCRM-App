# Stream CRM — Push Notifications: diseño técnico e implementación

**Fecha:** 17 de diciembre de 2026  
**Autor del proyecto:** Nataniel Rodríguez Venegas  
**Estado:** propuesta de diseño para revisión e implementación incremental  
**Stack:** Node.js, TypeScript, PostgreSQL, RabbitMQ, Redis, Socket.IO, IPC, Firebase Admin SDK

> Este documento parte de la arquitectura descrita por el desarrollador y de las pruebas realizadas. No se ha inspeccionado el repositorio ni el DDL completo. Los nombres, tipos y migraciones propuestos deben cotejarse con las entidades y convenciones existentes antes de aplicarlos.

## 1. Objetivo

Añadir un canal Push al Notification Service sin sustituir la lógica existente de Email, SMS, In-App o WebSocket. El nuevo feature debe permitir que los eventos de otros microservicios se traduzcan en notificaciones internas según una política de canales, las preferencias del usuario y la disponibilidad de instalaciones registradas.

El Notification Service seguirá siendo propietario de la lógica de notificaciones, su persistencia y la entrega a proveedores. El API Gateway seguirá siendo el punto de entrada externo y control de acceso, no el componente que decide cómo notificar.

### Lo existente que debemos conservar

| Componente | Comportamiento actual descrito |
|---|---|
| Email | Resend; se obtiene el identificador del proveedor y se persiste en deliveries. |
| SMS | WhatsSMS.io; probado con un destinatario real y con el identificador persistido desde el microservicio. |
| In-App | Notificaciones persistidas, consultadas por HTTP; las leídas dejan de aparecer en la consulta de pendientes. Confirmar en código el marcado como leído. |
| WebSocket | Comunicación en tiempo real, IPC y Socket.IO con Redis Adapter para múltiples instancias. |
| RabbitMQ | Comunicación mediante eventos y mensajes entre microservicios. |
| Workers | Procesamiento asíncrono y registro de resultados en `notification_deliveries`. |
| PostgreSQL | Persistencia de notificaciones y entregas independientes. |

Push no reemplaza a In-App ni a WebSocket. Una notificación interna puede persistirse una sola vez, comunicar su aparición por WebSocket y generar un delivery Push para cada instalación elegible.

## 2. Separar evento, canal, destinatario y estado

- **Evento:** hecho de negocio, por ejemplo `ticketing.assigned`.
- **Audiencia:** destinatario lógico (`user` o `customer`).
- **Canal:** `email`, `sms`, `push` y los canales que ya existen en el enum actual.
- **Destino:** correo, teléfono, instalación FCM o conexión/canal de socket, según corresponda.
- **Estado de lectura:** si un usuario ha visto la notificación In-App.
- **Estado de entrega:** estado del intento de envío a un proveedor o destino.

No confundir `read` de In-App con `delivered` de una entrega. Una notificación puede estar no leída aunque Resend haya aceptado el correo; también puede leerse antes de que termine un envío Push.

**In-App (HTTP):** se conserva el modelo actual. Un cliente consulta sus pendientes y al ver una notificación se marca como leída. La consulta HTTP filtra las leídas según el comportamiento actual.  
**WebSocket:** recibe eventos en tiempo real y puede disparar actualizaciones de la campana sin depender de recargar.  
**Push:** puede alertar fuera de la sesión WebSocket, siempre que exista una instalación registrada y autorizada.  
**Email/SMS:** siguen usando los destinos correspondientes, con las reglas de seguridad y consentimiento aplicables.

## 3. Arquitectura de eventos

```mermaid
flowchart TD
    A[Auth / Customer / Ticketing / Campaign / Import / Reports] --> B[RabbitMQ]
    B --> C[Notification consumer]
    C --> D[Validación y deduplicación]
    D --> E[Política de evento y audiencia]
    E --> F[Resolver preferencias y destinos]
    F --> G[Persistir notificación y deliveries]
    G --> H[Worker existente]
    H --> I[Email Sender]
    H --> J[SMS Sender]
    H --> K[Firebase Sender]
    G --> L[In-App HTTP y publicación WebSocket según flujo existente]
```

Los nombres de servicios y eventos del diagrama son ejemplos de dominios previstos, no una declaración de que todos están implementados.

### 3.1. Contrato de mensajes de RabbitMQ

No se propone reemplazar el envelope actual. Verificarlo y agregar únicamente los datos que falten. Un mensaje de dominio debe proporcionar un identificador estable de evento, el tipo de evento, el origen, la versión del esquema y los datos necesarios para resolver sus destinatarios.

Ejemplo únicamente ilustrativo:

```typescript
interface DomainEvent<T> {
    eventId: string;
    eventType: string;
    source: string;
    timestamp: string; // ISO 8601 UTC
    version: number;
    payload: T;
}
```

Ejemplo interno:

```json
{
  "eventId": "evt-002",
  "eventType": "ticketing.assigned",
  "source": "ticketing-service",
  "timestamp": "2026-12-17T06:35:00Z",
  "version": 1,
  "payload": {
    "ticketId": 250,
    "assignedUserId": 7,
    "priority": "high"
  }
}
```

Alternativamente, un microservicio puede emitir un comando explícito de notificación, por ejemplo para el código 2FA que Auth Service envía por correo. No es necesario introducir nuevos routing keys de RabbitMQ si el contrato actual ya distingue esos casos.

Las routing keys pueden identificar dominios y eventos, sin introducir nombres de proveedores. Nunca delegar a RabbitMQ la decisión de preferencias del usuario.

### 3.2. Audiencias

| Audiencia | Ejemplo | Resolución |
|---|---|---|
| Customer (externa) | Bienvenida al registrar un cliente | Se conserva la lógica existente: correo y teléfono válidos generan Email y SMS según reglas del evento. No buscar dispositivos de un usuario si el customer no tiene acceso autenticado. |
| Usuario interno | Ticket asignado o campaña fallida | Resolver los usuarios autorizados (asignado, responsable o administrador pertinente), políticas, preferencias y destinos de cada uno. |
| Operación de seguridad | Código 2FA | Canal explícito según reglas de Auth Service. No debe depender de preferencias generales de avisos. No enviar OTP por Push ni almacenar códigos en logs. |

Un evento `customer.created` también podría originar un aviso interno, pero sería una acción independiente dirigida a usuarios internos, no la misma entrega que se envía al cliente. Si se requiere avisar a varios administradores, crear una notificación lógica por destinatario o respetar el modelo de recipients existente; el estado de lectura debe ser individual.

## 4. Política de canales por evento

El evento define qué canales se permiten. La preferencia del usuario solo permite o impide canales dentro de esa política; no puede habilitar canales que la política del evento no contempla.

No enviar Push indiscriminadamente por todos los eventos. Priorizar los eventos accionables, importantes o que requieran atención fuera del CRM.

Ejemplo de política inicial **orientativa**, por confirmar:

| Evento | In-App / WebSocket interno | Push | Email interno | SMS interno |
|---|---|---|---|---|
| `customer.created` | Sí, si ya existe el aviso interno | No | No | No |
| `ticketing.created` | Sí | Opcional según negocio | No | No |
| `ticketing.assigned` | Sí | Sí | No | No |
| `ticketing.updated` | Sí | No | No | No |
| `ticketing.escalated` | Sí | Sí | Opcional si se autoriza | No |
| `campaign.completed` | Sí | Opcional | No | No |
| `campaign.failed` | Sí | Sí | Opcional si se autoriza | No |
| `report.generated` | Sí | Opcional | No | No |

La bienvenida externa por Email/SMS y los comandos de seguridad se mantienen separados de esta matriz. "Opcional" significa que aún debe definirse si la política autoriza ese canal, no que esté habilitado automáticamente.

### 4.1. Implementación de la política

Empezar con un mapa TypeScript versionado y testeable. No hace falta tabla de políticas ni interfaz de administración dinámica para el MVP.

```typescript
const notificationPolicies = {
    'ticketing.assigned': {
        audience: 'user',
        channels: ['websocket', 'push']
    },
    'ticketing.updated': {
        audience: 'user',
        channels: ['websocket']
    },
    'campaign.failed': {
        audience: 'user',
        channels: ['websocket', 'push']
    }
} as const;
```

Este ejemplo no reemplaza tus enums existentes. In-App es persistencia/visibilidad según el modelo actual, no un sender de FCM. Si tu enum representa In-App, conservarlo y documentar su significado.

Regla recomendada para eventos internos desconocidos: no activar Push por defecto; registrar una métrica/advertencia segura y decidir explícitamente si se ignora, se descarta de forma controlada o se dirige al DLQ según contrato. No romper los handlers existentes.

## 5. Modelo de datos PostgreSQL

Se proponen **dos tablas nuevas** y **una modificación a una tabla existente**. Una tabla de políticas no es necesaria en esta etapa. Confirmar nombres actuales, esquema, tipos de IDs y enums antes de ejecutar SQL.

### 5.1. Criterios de tipos y tamaño

- `INTEGER` (4 bytes) para PK/FK si coincide con los IDs existentes de Stream CRM. Capacidad de una secuencia positiva hasta 2.147.483.647. Usar `BIGINT` (8 bytes) si las tablas actuales ya lo usan o si se estima superar ese límite.
- `BOOLEAN` para estados binarios.
- `TIMESTAMPTZ` (8 bytes) para instantes; consistente con múltiples instancias y zonas horarias.
- `ENUM` de PostgreSQL (4 bytes por valor almacenado) para conjuntos muy estables, como plataforma. Reutilizar el enum de canales existente y su tipo exacto cuando sea adecuado.
- `TEXT` para identificadores opacos externos y claves de eventos que pueden evolucionar. No inventar límites de longitud de IDs FCM: no asumir que siempre miden 20 o 22 caracteres.
- En PostgreSQL, `VARCHAR(n)` no ahorra espacio frente a `TEXT` si el valor almacenado es el mismo; el límite es una validación de dominio. Evitar `CHAR(n)` para IDs opacos (relleno). Limitar solo cuando exista una regla real del dominio.
- No duplicar metadatos, correos, tokens o nombres de dispositivo sin necesidad. No guardar credenciales de Firebase en estas tablas.

### 5.2. Tabla `notification_devices`

Representa una **instalación de la aplicación**, no necesariamente un dispositivo físico único. Dos navegadores de una misma computadora pueden tener registros distintos. Firebase Installation ID (FID) es el identificador de envío propuesto para esta integración nueva.

| Campo | Tipo | Restricciones / default | Finalidad |
|---|---|---|---|
| `id` | INTEGER | PK, identity | Identificador interno. |
| `user_id` | INTEGER | NOT NULL | Usuario del Auth Service (referencia lógica). |
| `installation_id` | TEXT | NOT NULL, UNIQUE | FID de Firebase. Sin límite artificial; no vacío. |
| `platform` | notification_device_platform | NOT NULL | `web`, `android`, `ios`. |
| `disabled_at` | TIMESTAMPTZ | NULL | NULL implica elegible a nivel de registro; no garantiza recepción. |
| `last_seen_at` | TIMESTAMPTZ | NOT NULL, NOW() | Última actualización/registro válido del cliente. |
| `created_at` | TIMESTAMPTZ | NOT NULL, NOW() | Alta del registro. |
| `updated_at` | TIMESTAMPTZ | NOT NULL, NOW() | Última modificación (actualizar desde código o trigger). |

DDL propuesto:

```sql
CREATE TYPE notification_device_platform AS ENUM ('web', 'android', 'ios');

CREATE TABLE notification_devices (
    id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    user_id INTEGER NOT NULL CHECK (user_id > 0),
    installation_id TEXT NOT NULL UNIQUE
        CHECK (length(btrim(installation_id)) > 0),
    platform notification_device_platform NOT NULL,
    disabled_at TIMESTAMPTZ,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_notification_devices_active_user
    ON notification_devices (user_id)
    WHERE disabled_at IS NULL;
```

No crear una foreign key contra Auth Service si se trata de bases de datos independientes. Si existe multi-tenancy con IDs locales a cada tenant, añadir `tenant_id` y ajustar restricciones e índices antes de implementar; no asumir su existencia ni su tipo.

No añadir `provider` por ahora si Firebase será el único proveedor de Push. Si en el futuro hay varios proveedores, podría añadirse y redefinirse la unicidad a `(provider, installation_id)`.

**Gestión del ciclo de vida:**
- Registro idempotente y actualización de `last_seen_at` en cada sincronización válida.
- Desactivar al cerrar sesión cuando se deba impedir que un navegador compartido siga recibiendo avisos del usuario; desregistrar en cliente si corresponde al flujo de Firebase.
- Si otra cuenta inicia sesión en la misma instalación, garantizar que no se mantenga una asociación activa indebida con la cuenta anterior. Resolver cambio de propietario bajo autenticación; no aceptar reasignaciones arbitrarias a otro user_id.
- Revalidar identidad y configuración antes de enviar una entrega pendiente; no enviar una notificación de un usuario a una instalación que ahora pertenece a otro.
- Cuando Firebase confirme que un registro es inválido o ya no existe, desactivarlo. No eliminarlo porque pueden existir deliveries históricos vinculados.
- Los errores de payload no prueban que el dispositivo sea inválido.
- El servidor no puede verificar por sí solo el permiso actual del navegador en tiempo real; depende de sincronización del cliente y errores del proveedor. Mantener payloads discretos, sin información sensible visible en una pantalla bloqueada.

### 5.3. Tabla `notification_preferences`

Define preferencias **del usuario**, no por dispositivo. Para el MVP es suficiente desactivar una instalación mediante `disabled_at`. Si posteriormente se requieren preferencias por cada dispositivo y evento, añadir esa granularidad como feature separado.

| Campo | Tipo | Restricciones / default | Finalidad |
|---|---|---|---|
| `user_id` | INTEGER | NOT NULL | Usuario interno. |
| `event_pattern` | TEXT | NOT NULL | Evento exacto, categoría con wildcard final o `*` global. |
| `channel` | notification_preference_channel | NOT NULL | Canal configurable. |
| `enabled` | BOOLEAN | NOT NULL | Preferencia explícita. |
| `created_at` | TIMESTAMPTZ | NOT NULL, NOW() | Alta de configuración. |
| `updated_at` | TIMESTAMPTZ | NOT NULL, NOW() | Último cambio. |

Clave primaria compuesta `(user_id, event_pattern, channel)`. No hace falta un ID adicional si no se referencia la preferencia desde otras tablas. La PK permite consultar todas las preferencias de un usuario sin índice redundante.

El siguiente DDL es autónomo para ilustrar el modelo. Si el enum de canales existente coincide con el dominio de preferencias, reutilizarlo en lugar de crear el tipo `notification_preference_channel`. In-App no tiene que ser configurable como entrega externa; WebSocket solo se incluye si el producto decide hacer configurable ese transporte.

```sql
CREATE TYPE notification_preference_channel AS ENUM (
    'email', 'sms', 'push', 'websocket'
);

CREATE TABLE notification_preferences (
    user_id INTEGER NOT NULL CHECK (user_id > 0),
    event_pattern TEXT NOT NULL CHECK (
        event_pattern = '*'
        OR event_pattern ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+(\.\*)?$'
        OR event_pattern ~ '^[a-z][a-z0-9_]*\.\*$'
    ),
    channel notification_preference_channel NOT NULL,
    enabled BOOLEAN NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, event_pattern, channel)
);
```

El formato de event_pattern es una propuesta en minúsculas, separada por puntos; ajustar el CHECK a la nomenclatura real de RabbitMQ antes de ejecutar. No admitir expresiones regulares arbitrarias ingresadas por usuarios: solo coincidencia exacta o prefijos segmentados con wildcard final. Validar canales y patrones también en la aplicación.

Ejemplos:

| user_id | event_pattern | channel | enabled |
|---:|---|---|:---:|
| 7 | `*` | push | true |
| 7 | `ticketing.*` | push | true |
| 7 | `ticketing.updated` | push | false |
| 7 | `campaign.*` | push | false |
| 7 | `reports.*` | email | true |

**Precedencia propuesta:**
1. Política del evento y destinatario autorizado: si no admite el canal, nunca enviarlo.
2. Desactivación global explícita (`*`, canal, false): bloquea ese canal para todas las notificaciones opcionales.
3. Preferencia exacta de evento.
4. Patrón de prefijo más específico (por segmentos, p. ej. `ticketing.assignment.*` antes de `ticketing.*`).
5. Preferencia global true, si existe.
6. Default de la aplicación. Para Push opcional, preferir false en ausencia de preferencia explícita. Registrar dispositivo no equivale a aceptar todos los eventos.
7. Disponibilidad del destino y reglas aplicables.

Si preferís que un evento específico pueda anular un false global, es otra política válida; documentarla y probarla explícitamente. La recomendación anterior trata la desactivación global como opt-out real.

Las notificaciones obligatorias de seguridad y el comportamiento externo existente se evalúan con sus propias reglas, no contra estas preferencias operativas internas.

### 5.4. Modificar `notification_deliveries`

Agregar una referencia opcional al dispositivo. Email y SMS mantienen NULL.

| Campo | Tipo | Restricciones | Finalidad |
|---|---|---|---|
| `device_id` | INTEGER | NULL, FK local a notification_devices(id) | Destino de una entrega Push; un delivery por instalación. |

```sql
ALTER TABLE notification_deliveries
    ADD COLUMN device_id INTEGER
    REFERENCES notification_devices(id) ON DELETE RESTRICT;

-- Comprobar primero que el tipo del enum del canal admite 'push'.
-- Añadir esta restricción después de validar el significado del canal
-- y los datos históricos:
ALTER TABLE notification_deliveries
    ADD CONSTRAINT ck_notification_delivery_push_device
    CHECK (
        (channel = 'push' AND device_id IS NOT NULL)
        OR (channel <> 'push' AND device_id IS NULL)
    );

CREATE INDEX idx_notification_deliveries_device
    ON notification_deliveries (device_id)
    WHERE device_id IS NOT NULL;

-- Solo si notification_id identifica una notificación lógica
-- individual por destinatario:
CREATE UNIQUE INDEX uq_notification_push_device
    ON notification_deliveries (notification_id, device_id)
    WHERE device_id IS NOT NULL;
```

Si channel es nullable, validar previamente y mantener NOT NULL cuando sea parte del contrato. Si ya existe una restricción UNIQUE sobre `(notification_id, channel)`, revisarla: impediría dos entregas Push de la misma notificación a dos instalaciones. Ajustarla preservando la deduplicación de Email/SMS. No ejecutar DROP sin inspeccionar los constraints actuales y las reglas de unicidad por destinatario. Si una notificación agrupa varios destinatarios, adaptar la clave al modelo de recipients.

Si el enum de canales viene de PostgreSQL, añadir el valor `push` en una migración compatible antes de usarlo en nuevos constraints (en PostgreSQL, el valor recién añadido puede requerir confirmar la transacción antes de usarlo). También actualizar enums TypeScript, DTOs, validadores y serialización.

`provider_message_id` debe aceptar identificadores de Firebase (p. ej., ruta de recurso). Usar TEXT si el tipo actual tiene un límite insuficiente. No añadir una segunda columna para message IDs. Reutilizar timestamps, intentos y campos de error.

Ejemplo:

| id | notification_id | channel | device_id | provider_message_id |
|---:|---:|---|---:|---|
| 501 | 350 | email | NULL | ID Resend |
| 502 | 350 | sms | NULL | ID WhatsSMS |
| 503 | 350 | push | 1 | projects/.../messages/... |
| 504 | 350 | push | 2 | projects/.../messages/... |

La notificación In-App continúa teniendo su estado de lectura independiente. No se crea una notificación lógica adicional por cada instalación.

## 6. Resolución de canales y destinos

Componentes sugeridos (nombres orientativos):

- `NotificationChannelPolicy`: reglas por evento, audiencia y canal.
- `NotificationPreferencesRepository`: consulta de preferencias de usuarios.
- `NotificationDevicesRepository`: registro y consulta de instalaciones activas.
- `NotificationChannelResolver`: calcula los destinos efectivos.
- Generador de deliveries existente: persiste los resultados.
- Sender existente por canal: ejecuta el envío y normaliza su resultado, sin resolver políticas.

Pseudocódigo conceptual:

```typescript
for (const recipient of authorizedRecipients) {
    const policy = resolvePolicy(event.eventType, recipient.type);

    // Preservar el caso externo y el comando 2FA actuales.
    // Para usuarios internos:
    const channels = allowedChannels(policy, recipient.preferences);

    const notification = await persistLogicalNotification(/* current model */);

    for (const channel of channels) {
        const destinations = await resolveDestinations(channel, recipient);

        for (const destination of destinations) {
            await createDelivery(notification.id, channel, destination);
        }
    }
}
```

El pseudocódigo omite transacciones, idempotencia, manejo de errores y el flujo In-App/WebSocket existente; no es código para copiar literalmente. Preferir deduplicación y persistencia de notificación/deliveries de forma atómica cuando compartan la misma base. Si ya existe Outbox, utilizarlo para emitir eventos de manera fiable. Confirmar ACK de RabbitMQ solo después de la persistencia comprometida o la transferencia durable de responsabilidad según el diseño existente.

Cuando el usuario no tenga una instalación activa, no crear un delivery Push sin destino. Si el resto de canales aplica, continuar con ellos.

## 7. Configuración de Firebase en el microservicio

Estado al finalizar las pruebas preliminares:
- Proyecto Firebase `stream-crm-push-notifications`, plan Spark.
- Cloud Messaging API V1 habilitada.
- Certificado Web Push/VAPID creado.
- Credenciales de Service Account descargadas fuera del repo con permisos locales 400.
- Firebase Admin SDK 14.7.0 instalado; importación verificada por el desarrollador.
- Pendiente confirmar autenticación efectiva, registro del cliente y envío real.

Variables de ejemplo (sin secretos):

```env
FIREBASE_PROJECT_ID=stream-crm-push-notifications
GOOGLE_APPLICATION_CREDENTIALS=/absolute/private/path/firebase-service-account.json
```

El archivo privado no se versiona; usar ADC, montar como secreto de solo lectura en despliegues y preferir identidad administrada en entornos compatibles. Evitar FTP sin cifrado. El cliente web recibe configuración pública y clave pública VAPID, nunca la private key de la Service Account.

Configuración inicial ESM:

```typescript
import { initializeApp, applicationDefault } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import { env } from './enviroment.ts';

const app = initializeApp({
    credential: applicationDefault(),
    projectId: env.firebase.project_id
});

export default getMessaging(app);
```

Asegurar que dotenv/Envalid haya cargado las variables antes de la inicialización. Inicializar una vez por proceso que lo necesite; los workers IPC deben tener acceso a la configuración y archivo. Se puede añadir protección para múltiples inicializaciones si el bootstrap real la requiere.

Prueba aislada: obtener un access token con `app.options.credential?.getAccessToken()` y registrar solo éxito y expiración, nunca el token. Luego eliminar el código temporal.

## 8. Cliente web de prueba y registro

1. En Firebase Console registrar una app Web.
2. Crear un cliente de prueba en localhost (no es necesario construir el frontend del CRM).
3. Instalar SDK web Firebase compatible con las APIs FID actuales.
4. Inicializarlo con la configuración pública y registrar un Service Worker (`firebase-messaging-sw.js`).
5. Pedir permiso de notificaciones tras una acción explícita del usuario.
6. Registrar la instalación en FCM con clave pública VAPID, obtener el FID por el callback de registro recomendado en la documentación actual.
7. Para la primera prueba, pasar el FID manualmente al sender y comprobar la recepción en el navegador; luego implementar el registro autenticado vía HTTP.
8. Probar foreground y background. Evitar que el Service Worker muestre dos notificaciones si FCM ya muestra una automáticamente.

La documentación actual recomienda enviar a FIDs mediante el campo `fid`; no mezclar el flujo moderno con APIs de registration tokens heredadas. Confirmar que las versiones concretas del SDK web y Admin exponen esas funciones. Si no, adaptar la prueba de forma explícita según la documentación de las versiones instaladas.

### API HTTP propuesta

| Método | Ruta | Finalidad |
|---|---|---|
| POST | /notification-devices | Registrar/actualizar instalación del usuario autenticado. |
| GET | /notification-devices | Consultar instalaciones propias. |
| DELETE | /notification-devices/:id | Desactivar instalación propia sin eliminar historial. |
| GET | /notification-preferences | Consultar preferencias propias. |
| PUT | /notification-preferences | Upsert de preferencias (individuales o lote según contrato). |

Los nombres se ajustarán al router actual. El user_id debe venir del contexto autenticado y validado, no del body arbitrario. Verificar aislamiento por usuario y tenant si aplica. Restringir acceso a endpoints internos desde Gateway, usando los permisos/red y autenticación de servicio existentes.

## 9. FirebaseSender

Implementar como adaptador de infraestructura al contrato de sender existente. El sender recibe el destino ya resuelto; no consulta preferencias ni decide destinatarios.

Ejemplo ilustrativo de envío, no la interfaz final:

```typescript
import firebaseMessaging from './firebase.config.ts';

async function sendPush(
    installationId: string,
    title: string,
    body: string,
    notificationId: number
): Promise<string> {
    return firebaseMessaging.send({
        fid: installationId,
        notification: { title, body },
        data: { notificationId: String(notificationId) }
    });
}
```

En FCM los valores de data deben ser strings. Enviar solo datos esenciales para navegar al recurso autorizado; evitar PII, datos de customers, detalles de tickets sensibles o códigos 2FA. El cliente consulta detalles al backend por HTTP con autorización normal.

Persistir el message ID devuelto en `provider_message_id`. Si el contrato de sender emplea un objeto normalizado, retornar el ID según su forma real.

### Estados, fallos y reintentos

FCM puede aceptar un mensaje sin que esté confirmado como recibido. Si tu sistema actual utiliza `delivered` como aceptación del proveedor, documentar esa semántica temporal; valorar renombrar a `accepted`/ `submitted` mediante migración posterior. No afirmar que se entregó al dispositivo sin evidencia.

- FCM acepta el mensaje: guardar provider ID y marcar éxito del envío al proveedor.
- FCM confirma registro inválido/no registrado: fallo permanente para ese destino y desactivación de la instalación.
- Error de payload o credenciales: fallo de configuración/contrato; no desactivar el dispositivo por ello.
- Errores transitorios: aplicar política actual de reintento, backoff y jitter; respetar límites del proveedor.
- Timeout de resultado ambiguo: no asumir que nunca se envió; reintentos pueden duplicar avisos. Usar ID lógico/delivery para deduplicar cuando sea viable, especialmente en UI.
- Reintentar únicamente el delivery fallido, no el conjunto de canales ni instalaciones exitosas.
- No reencolar en masa registros históricos marcados erróneamente como entregados. Si requieren corrección, hacerlo de forma selectiva y auditada, sin reenviar SMS o correos reales por accidente.
- Aplicar los mecanismos existentes de DLQ, circuit breaker y observabilidad donde corresponda; comprobar su implementación efectiva antes de afirmar que cubren todos los casos.

## 10. Plan de implementación incremental

### Fase A — Validar FCM de extremo a extremo
- [x] Crear proyecto, habilitar API y generar VAPID.
- [x] Generar cuenta de servicio y almacenar credenciales fuera de Git.
- [x] Instalar Firebase Admin SDK y verificar importación.
- [ ] Crear configuración y verificar autenticación.
- [ ] Crear cliente web mínimo, registrar instalación y obtener FID.
- [ ] Enviar un Push real desde backend y comprobar recepción.
- [ ] Validar retorno de message ID.

### Fase B — Modelo de dispositivos e integración mínima
- [ ] Revisar contrato de eventos, enum real, tablas notifications/deliveries, sender actual y unicidad.
- [ ] Crear notification_devices y repositorio.
- [ ] API autenticada de registro/desactivación.
- [ ] Agregar canal push y device_id al delivery, con índices y constraints revisados.
- [ ] Implementar FirebaseSender y registrar en el dispatcher existente.
- [ ] Probar un evento interno explícito (p. ej. ticketing.assigned) en entorno local.
- [ ] Probar un usuario con dos instalaciones y un fallo independiente de una de ellas.

### Fase C — Políticas y preferencias
- [ ] Definir matriz real de eventos y audiencias con los dominios del CRM.
- [ ] Crear notification_preferences y repositorio.
- [ ] Implementar resolución exacta, namespace y default.
- [ ] Mantener intactos Customer y Auth/2FA; agregar pruebas de regresión.
- [ ] Implementar resolución de destinatarios autorizados y de destinos disponibles.
- [ ] Incorporar sincronización al recibir cambios de registro/permission y logout.
- [ ] Revalidar elegibilidad antes del envío (política y preferencias opcionales).

### Fase D — Endurecimiento y portafolio
- [ ] Tests unitarios de políticas y preferencias.
- [ ] Mock de sender para integración y pruebas de carga sin envíos reales.
- [ ] Tests de concurrencia y duplicación de RabbitMQ.
- [ ] Errores permanentes/reintentables diferenciados según proveedor.
- [ ] Logs estructurados con event ID, notification ID, delivery ID, canal y resultado, sin secretos, OTP o destinos completos.
- [ ] Métricas por canal, latencias, aceptaciones, fallos y reintentos; verificar permisos y seguridad de despliegue.
- [ ] Documentar arquitectura y casos demostrables de entrega multicanal con evidencia.

## 11. Casos de prueba mínimos

| Caso | Resultado esperado |
|---|---|
| Customer con correo + teléfono | Se conservan dos deliveries según lógica actual; no Push al customer sin instalación/portal. |
| 2FA por Email | Se mantiene el flujo de Auth y no se desactiva por preferencias de avisos. |
| Ticket asignado, Push activo, dos dispositivos | Una notificación lógica y dos deliveries Push independientes, más el comportamiento In-App/WebSocket permitido. |
| Ticket actualizado, usuario habilitó todos los canales | Solo los autorizados por la política; no Push si la política no lo admite. |
| Push deshabilitado globalmente | No se crean entregas Push opcionales. |
| Push activo sin instalación | No se crea entrega imposible; los demás canales siguen. |
| Preferencia específica false y categoría true | Se aplica false al evento exacto. |
| Dispositivo anterior desactivado | No se envía a él; las demás instalaciones activas conservan elegibilidad. |
| Cambio de cuenta en navegador compartido | No se envían deliveries pendientes de la cuenta anterior al nuevo usuario. |
| Evento RabbitMQ repetido | No duplicar notificación lógica ni deliveries. |
| Lectura In-App vía HTTP | Se marca como leída para ese destinatario y deja de aparecer en pendientes; no altera estados de envío. |
| Usuario sin WebSocket activo | Puede recibir Push si está habilitado y consultar pendientes posteriormente por HTTP. |
| Cambio de preferencia con delivery encolado | Si se deshabilitó el canal antes del envío, suprimir el delivery opcional conforme a política documentada. |
| Firebase acepta una entrega | Guardar message ID; no inferir entrega física. |
| FCM informa registro no válido | Desactivar destino y no reintentar permanentemente sobre él. |
| Fallo Push de una instalación | No volver a enviar al otro dispositivo ni a los canales exitosos. |

## 12. Decisiones a confirmar antes de migrar

- ¿Cómo representa actualmente notifications a su destinatario y el estado de lectura? ¿Una fila por usuario o una tabla de destinatarios?
- ¿Cómo está definido exactamente el enum de canal? ¿Cómo se diferencian In-App y WebSocket en el dispatcher?
- ¿Cuáles son las restricciones únicas y estados actuales de notification_deliveries? ¿Hay tipos INTEGER o BIGINT?
- ¿Cómo se registra el evento procesado (processed_events) y su relación con las transacciones?
- ¿Qué eventos internos deben generar Push realmente y a quién se notifica?
- ¿Qué pasa con las políticas opcionales si no hay preferencias? Propuesta: Push opt-in explícito.
- ¿Se requiere aislamiento multi-tenant por ID y permisos?
- ¿Cómo se registran y desactivan instalaciones en login/logout/multisesión?
- ¿Es suficiente la cuenta de servicio actual o conviene crear posteriormente una identidad con permisos mínimos solo de FCM?

## 13. Referencias técnicas

- Firebase Admin SDK: https://firebase.google.com/docs/admin/setup
- Envío de mensajes y FID: https://firebase.google.com/docs/cloud-messaging/send/admin-sdk
- Registro y configuración Web: https://firebase.google.com/docs/cloud-messaging/web/get-started
- Recepción Web y Service Worker: https://firebase.google.com/docs/cloud-messaging/web/receive-messages
- Gestión de registros: https://firebase.google.com/docs/cloud-messaging/manage-tokens
- Errores FCM: https://firebase.google.com/docs/cloud-messaging/error-codes
- PostgreSQL, tipos de caracteres: https://www.postgresql.org/docs/current/datatype-character.html

**Conclusión:** la complejidad valiosa del feature está en el diseño del enrutamiento por eventos, la identidad de cada instalación, las preferencias, la deduplicación, la trazabilidad por destino y la separación entre lectura y entrega. Firebase es un adaptador; la arquitectura debe seguir funcionando independientemente del proveedor. Implementar por fases y realizar pruebas de regresión sobre los flujos existentes.
