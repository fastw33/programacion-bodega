# Programación Bodega

API independiente de Genika para Bodega y Servicios Generales. Usa Node.js 24, Express, MongoDB y Mongoose.

## Desarrollo local

Con Node.js 24 y MongoDB para desarrollo, use `.env.example` como referencia para `.env`. La conexión local usa la base `programacion_bodega` en `127.0.0.1:27017`. Ajuste el origen del portal y configure `WMS_JWT_SECRET` con el secreto de firma del WMS por el canal interno de despliegue. Ejecute `npm ci` y `npm start`. La API local escucha en `127.0.0.1:3048` por defecto. `GET /health` verifica la disponibilidad de MongoDB sin exponer detalles internos.

`npm test` ejecuta pruebas con un proceso temporal de `mongod` enlazado a localhost y elimina su carpeta de datos al terminar. Si el ejecutable queda fuera del PATH, configure `TEST_MONGOD` con su ruta. Las pruebas usan una clave JWT de prueba y un almacenamiento simulado.

## Acceso

Las rutas `/api` requieren el Bearer JWT de WMS. La API verifica la firma HS256, el vencimiento, la identidad de usuario y personal, y el estado de cambio de clave. `WMS_JWT_ISSUER` y `WMS_JWT_AUDIENCE` permiten exigir esos campos cuando el emisor los incluya.

Los permisos son booleanos en el objeto `permisos` de WMS:

| Área | Prefijo |
| --- | --- |
| Bodega | `programacionBodega` |
| Servicios Generales | `programacionServiciosGenerales` |

Cada prefijo acepta los sufijos `Operador`, `Supervisor`, `Administrar` y `Gerencia`. Por ejemplo, `programacionBodegaOperador: true` permite operar las asignaciones propias de Bodega. `Administrar` gestiona la maestra y el plan. `Supervisor` programa para su área. `Gerencia` consulta actividades del área. `esAdmin: true` habilita los permisos de ambas áreas. Las acciones sobre el cronómetro requieren que la persona autenticada sea la asignada. `GET /api/mi-perfil` devuelve las áreas y roles habilitados.

## Rutas principales

| Acción | Ruta |
| --- | --- |
| Consultar y crear tipos de actividad | `GET /api/maestras?area=bodega`, `POST /api/maestras` |
| Editar o desactivar un tipo | `PATCH /api/maestras/:id` |
| Consultar Mi turno, filtrar por fecha y ver historial | `GET /api/actividades?area=bodega&soloMias=true`, `GET /api/actividades/:id` |
| Programar y asignar | `POST /api/actividades`, `PATCH /api/actividades/:id/programacion` |
| Repetir durante varios días | `POST /api/actividades/series` con `Idempotency-Key` |
| Iniciar una actividad elegida por el operador | `POST /api/actividades/directas` |
| Registrar e iniciar un imprevisto | `POST /api/actividades/imprevistas` |
| Iniciar o reanudar, pausar y deshacer | `POST /api/actividades/:id/inicio`, `/pausa`, `/deshacer-inicio` |
| Aplazar un aviso | `POST /api/actividades/:id/aplazar` |
| Solicitar y resolver una cancelación | `POST /api/actividades/:id/solicitud-cancelacion`, `POST /api/actividades/:id/solicitud-cancelacion/resolver` |
| Registrar el fin y la evidencia | `POST /api/actividades/:id/cierre`, `PUT /api/actividades/:id/evidencia` |
| Descargar la foto autorizada | `GET /api/actividades/:id/evidencia` |
| Consultar el tablero y las revisiones | `GET /api/rendimiento/datos`, `GET /api/rendimiento/revisiones` |

Al programar, el campo `dia` usa `YYYY-MM-DD` en hora de Colombia. `hora` puede ser nula para trabajo durante el día y `horaAviso` puede fijarse en `HH:mm`. La asignación usa el `id_personal` de Genika. Una serie recibe `dias` entre 2 y 90 y genera una ocurrencia por fecha. Para reintentar la creación de la misma serie, conserve el encabezado y el cuerpo originales.

La interfaz debe enviar `POST /cierre` al capturar la foto. El servidor guarda ese instante y deja el estado en `evidencia_pendiente`. La interfaz envía después una sola imagen en el campo multipart `foto`. Al guardar la foto, el estado cambia a `realizada`. Se puede reintentar el envío sobre la misma actividad. Si la maestra define una unidad, el cierre recibe `cantidad`. Un aplazamiento recibe `minutos` y `motivo`, con `detalle` obligatorio cuando el motivo es `otro`.

## Servicios y controles

- **CORS y HTTPS.** Establezca los orígenes exactos en `CORS_ORIGINS`. En producción la API exige HTTPS. Si termina TLS en un proxy, configure en `TRUST_PROXY` únicamente las IP o redes controladas que conectan directamente a la API.
- **Límites.** La configuración aplica límites por IP y por persona a escrituras y cargas. Los contadores residen en memoria de cada instancia. Para varios procesos o réplicas se requiere un límite compartido en el proxy o un almacén común para los contadores.
- **Fotos.** Configure `S3_REGION`, el endpoint compatible de Leads si aplica y credenciales con acceso limitado al bucket privado `programacionbodega`. El SDK obtiene las credenciales del entorno o rol asignado. La API valida la firma y el tamaño del archivo, decodifica y vuelve a guardar JPEG, PNG y WebP como WebP, y entrega la evidencia solo mediante una ruta autenticada.
- **Push.** Configure `NOTIFICATIONS_URL` con la URL completa del `/tikets/notifications/system` de TareasYProyectos y `NOTIFICATIONS_TOKEN` con una credencial de servicio aceptada por esa API. El trabajador reintenta los avisos vigentes y usa una clave de deduplicación. El portal abre los avisos de actividad desde `/programacion-bodega/mi-turno?actividad=...`.
- **Directorio y permisos.** Configure `WMS_API_URL` hacia `/api` de WMS. Para consultar operadores por área, WMS debe exponer `GET /usuario/operadores-programacion`. El formulario de Perfil Admin guarda los cambios de este módulo mediante `PATCH /usuario/:id/permisos/programacion-bodega` en WMS.
- **Horarios.** Configure `CONTROL_INGRESOS_DB_ENV` con la ruta del archivo de configuración de la base de Control de Ingresos. La API cruza el `id_personal` de WMS con el documento de Control de Ingresos y consulta los horarios en una transacción de solo lectura.

En el portal, configure `VITE_PROGRAMACION_BODEGA_API_URL` antes de compilar. El valor de Docker por defecto es `/programacion-bodega-api/api`. Configure el proxy que atiende el portal para enviar `/programacion-bodega-api/` a esta API quitando ese prefijo, de modo que `/programacion-bodega-api/api/mi-perfil` llegue como `/api/mi-perfil`.
