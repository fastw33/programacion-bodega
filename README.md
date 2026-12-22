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
| Residuos Industriales | `programacionResiduosIndustriales` |

Los permisos se combinan por área. Se conservan las claves de WMS para los perfiles existentes.

| Sufijo de la clave | Acceso |
| --- | --- |
| `Operador` | Mi turno, consulta de asignaciones propias, historial y promedios. Identifica al personal asignable. |
| `Gerencia` | Programación, consulta de Operación diaria y Agenda. |
| `Administrar` | Maestras, solo consulta del catálogo. |
| `Supervisor` | Todos los menús del área, incluido Datos. Puede programar, ejecutar, gestionar maestras y revisar registros. |

Solo Supervisor puede modificar actividades, incluso las propias. La administración global (`esAdmin`) incluye supervisión en todas las áreas. El permiso general de Gestión de Bodega no concede acceso a Programación. Los cambios de permisos se aplican al renovar la sesión de WMS.

## Rutas principales

| Acción | Ruta |
| --- | --- |
| Consultar y crear tipos de actividad | `GET /api/maestras?area=bodega`, `POST /api/maestras` |
| Editar o desactivar un tipo | `PATCH /api/maestras/:id` |
| Consultar Mi turno, filtrar por fecha y ver historial | `GET /api/actividades?area=bodega&soloMias=true`, `GET /api/actividades/:id` |
| Programar y asignar | `POST /api/actividades`, `PATCH /api/actividades/:id/programacion` |
| Programar para varias personas o todo el equipo | `POST /api/actividades/grupos` con `Idempotency-Key` |
| Repetir durante varios días | `POST /api/actividades/series` con `Idempotency-Key` |
| Iniciar una actividad elegida por el operador | `POST /api/actividades/directas` |
| Registrar e iniciar un imprevisto | `POST /api/actividades/imprevistas` |
| Iniciar o reanudar, pausar y deshacer | `POST /api/actividades/:id/inicio`, `/pausa`, `/deshacer-inicio` |
| Aplazar un aviso | `POST /api/actividades/:id/aplazar` |
| Solicitar y resolver una cancelación | `POST /api/actividades/:id/solicitud-cancelacion`, `POST /api/actividades/:id/solicitud-cancelacion/resolver` |
| Registrar el fin y la evidencia | `POST /api/actividades/:id/cierre`, `PUT /api/actividades/:id/evidencia` |
| Descargar la foto autorizada | `GET /api/actividades/:id/evidencia` |
| Consultar el tablero y las revisiones | `GET /api/rendimiento/datos`, `GET /api/rendimiento/revisiones` |

Al programar, el campo `dia` usa `YYYY-MM-DD` en hora de Colombia. La fecha y la hora deben estar en el futuro. El aviso se programa automáticamente a la hora prevista. La asignación usa el `id_personal` de Genika. Una serie recibe `dias` entre 2 y 90 y genera una ocurrencia por fecha. Para reintentar la creación de la misma serie, conserve el encabezado y el cuerpo originales.

Una asignación grupal usa `destino` con `tipo: "equipo"` o `tipo: "seleccion"` y una lista `personas`. Se guarda una actividad por fecha. En la respuesta de creación, `total` cuenta actividades y `personas` cuenta destinatarios. El campo `asignadoA` de cada actividad contiene un identificador individual o un arreglo de identificadores. El índice único de actividades en curso abarca a cada integrante. La ejecución se cuenta una vez en el resumen y una vez por integrante en el rendimiento personal. Las ejecuciones en equipo quedan fuera de las muestras de calibración individual.

Al arrancar, la API consolida las copias antiguas de un grupo y fecha original solo si siguen pendientes y sin intervenciones. Conserva las copias como enlaces al registro común para los avisos existentes. Los grupos con ejecuciones, cambios de programación o cancelaciones previas conservan sus registros independientes.

La interfaz debe enviar `POST /cierre` al capturar la foto. El servidor guarda ese instante y deja el estado en `evidencia_pendiente`. La interfaz envía después una sola imagen en el campo multipart `foto`. Al guardar la foto, el estado cambia a `realizada`. Se puede reintentar el envío sobre la misma actividad. Si la maestra define una unidad, el cierre recibe `cantidad`. Un aplazamiento recibe `minutos` y `motivo`, con `detalle` obligatorio cuando el motivo es `otro`.

## Servicios y controles

- **CORS y HTTPS.** Establezca los orígenes exactos en `CORS_ORIGINS`. Mantenga el puerto de la API en la red privada y configure el proxy para terminar TLS y redirigir HTTP a HTTPS. Si configura `TRUST_PROXY` con las IP o redes de confianza que conectan directamente con la API, la aplicación también valida el protocolo en producción.
- **Límites.** La configuración aplica límites por IP y por persona a escrituras y cargas. Los contadores residen en memoria de cada instancia. Para varios procesos o réplicas se requiere un límite compartido en el proxy o un almacén común para los contadores.
- **Fotos.** Configure `S3_REGION`, el endpoint compatible de Leads si aplica y credenciales con acceso limitado al bucket privado `programacionbodega`. El SDK obtiene las credenciales del entorno o rol asignado. La API valida la firma y el tamaño del archivo, decodifica y vuelve a guardar JPEG, PNG y WebP como WebP, y entrega la evidencia solo mediante una ruta autenticada.
- **Push.** Configure `NOTIFICATIONS_URL` con la URL completa del `/tikets/notifications/system` de TareasYProyectos y `NOTIFICATIONS_TOKEN` con una credencial de servicio aceptada por esa API. El trabajador reintenta los avisos vigentes y usa una clave de deduplicación. El portal abre los avisos de actividad desde `/programacion-bodega/mi-turno?actividad=...`.
- **Directorio y permisos.** Configure `WMS_API_URL` hacia `/api` de WMS. Para consultar operadores por área, WMS debe exponer `GET /usuario/operadores-programacion`. El formulario de Perfil Admin guarda los cambios de este módulo mediante `PATCH /usuario/:id/permisos/programacion-bodega` en WMS.
- **Horarios.** Configure `CONTROL_INGRESOS_API_URL` con la URL base de Control de Ingresos. Programación Bodega consulta `GET /app/personal` con el JWT de la sesión y cruza el `id_personal` de WMS con el documento de Control de Ingresos. En instalaciones que todavía usan conexión directa a MySQL, se admite `CONTROL_INGRESOS_DB_ENV` cuando la URL está vacía.

En el portal, configure `VITE_PROGRAMACION_BODEGA_API_URL` antes de compilar. El valor de Docker por defecto es `/programacion-bodega-api/api`. Configure el proxy que atiende el portal para enviar `/programacion-bodega-api/` a esta API quitando ese prefijo, de modo que `/programacion-bodega-api/api/mi-perfil` llegue como `/api/mi-perfil`.

## Despliegue en QA y producción

Use Node.js 24 y una configuración independiente por ambiente. En Coolify seleccione el build pack **Dockerfile** y el puerto interno `3048`. El Dockerfile incluye un health check a `/health` que puede usar con la opción Healthcheck del panel desactivada. Tome como base [`.env.deploy.example`](.env.deploy.example) y agregue sus variables en **Runtime**. Para instalar sin contenedor, puede guardar la configuración como `.env` en el directorio de la API y usar `HOST=127.0.0.1` si el proxy corre en el mismo host. Guarde los secretos del backend en el servidor o en el gestor de secretos del servicio. Solo la URL pública del módulo se configura con el prefijo `VITE_`.

| Variable | Valor para cada ambiente |
| --- | --- |
| `NODE_ENV` | `production` tanto en QA publicado como en producción. |
| `HOST`, `PORT` | `127.0.0.1:3048` si el proxy corre en el mismo host que la API. Si la red privada del servicio requiere escuchar en todas las interfaces, use `HOST=0.0.0.0` y mantenga el puerto de la API accesible solo al proxy. Si ambos ambientes comparten host, asigne un puerto distinto a cada uno. |
| `MONGODB_URI` | URI completa con `programacion_bodega` en producción y una base independiente en QA. Use una cuenta exclusiva para esa base. `authSource` corresponde a la base donde se creó el usuario. Codifique los caracteres especiales del usuario o la contraseña para incluirlos en la URI. |
| `WMS_JWT_SECRET`, `WMS_API_URL` | El valor exacto de `JWT_SECRET` del WMS de ese ambiente y su URL HTTPS terminada en `/api`. El WMS actual emite tokens sin `iss` ni `aud`, así que los campos `WMS_JWT_ISSUER` y `WMS_JWT_AUDIENCE` quedan vacíos. |
| `CORS_ORIGINS`, `TRUST_PROXY` | Orígenes HTTPS del portal, separados por comas y sin rutas. En Coolify, `TRUST_PROXY` es opcional si el proxy termina TLS y redirige HTTP a HTTPS. Si se configura, el proxy debe reenviar el protocolo por `X-Forwarded-Proto`. Sin este ajuste, el límite general por IP cuenta las peticiones bajo la dirección del proxy. |
| `S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, `S3_FORCE_PATH_STYLE` | Bucket privado por ambiente para fotos. Para MinIO configure `S3_FORCE_PATH_STYLE=true` y el endpoint HTTPS de la API S3. Si el proveedor no asigna un rol, inyecte `AWS_ACCESS_KEY_ID` y `AWS_SECRET_ACCESS_KEY`, con `AWS_SESSION_TOKEN` si corresponde. La cuenta necesita permisos para guardar, leer y eliminar objetos en el bucket. |
| `S3_ALLOW_HTTP_INTERNAL` | Deje `false` por defecto. Si la API y MinIO están en la misma red Docker privada, puede usar `true` con un nombre de servicio de una sola etiqueta, por ejemplo `S3_ENDPOINT=http://minio-interno:9000`. El tráfico de fotos entre esos servicios viaja sin TLS en ese caso. |
| `CONTROL_INGRESOS_API_URL` | URL HTTPS base de Control de Ingresos, por ejemplo `https://app.appfastway.com`. |
| `NOTIFICATIONS_URL`, `NOTIFICATIONS_TOKEN` | URL HTTPS completa de `/tikets/notifications/system` y token firmado y vigente que acepte TareasYProyectos del mismo ambiente. Configure el par para habilitar recordatorios. |

Desde el directorio de la API puede validar la configuración antes de arrancar, con las mismas variables que tendrá el servicio. El comando solo muestra el estado o los nombres de variables que requieren corrección.

```sh
node -e "const {loadProjectEnv,readConfig}=require('./src/config/env');loadProjectEnv();readConfig();console.log('Configuración válida')"
```

Para instalar sin contenedor, ejecute `npm ci --omit=dev` y `npm start`. Publique las rutas de directorio y permisos del WMS del mismo ambiente antes de habilitar el módulo en el portal. Si la API tiene su propio dominio en Coolify, compile el portal con `VITE_PROGRAMACION_BODEGA_API_URL=https://programacion-api.example.invalid/api`. Compruebe que `GET /health` en el dominio de la API o `GET /programacion-bodega-api/health` a través del proxy del portal devuelve `200` con `{"status":"ok"}`. Desde el portal, inicie una sesión de prueba de WMS, confirme que el módulo consulta `/api/mi-perfil` y el directorio de operadores, y complete una tarea de prueba con foto. Si hay recordatorios configurados, verifique la entrega con una cuenta de prueba.
