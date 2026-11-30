# Sistema de postulación TRM

Aplicación temporal de contingencia para el Taller de Razonamiento Matemático UC. Mantiene el flujo público de postulación y recomendación; usa un libro Excel privado como almacenamiento y genera los dos formatos Excel que administra la coordinación.

## Requisitos

- Node.js 24 o superior
- npm

## Instalación y desarrollo local

En PowerShell, desde la carpeta del proyecto:

```powershell
npm install
Copy-Item .env.example .env
npm run dev
```

La aplicación queda en `http://localhost:3000`. Comprueba que está activa en `http://localhost:3000/healthz`.

Rutas principales:

- `/`: portada basada en el sitio actual.
- `/galeria/`: galería con las imágenes locales de 2022 y 2023.
- `/contactenos`: formulario de consultas enviado a `trm@mat.uc.cl`.
- `/postular`: formulario de postulación.
- `/login`: aviso de que el portal estudiantil queda fuera de esta contingencia; no solicites credenciales por esa vía.
- `/admin/login`: acceso de coordinación.
- `/admin`: postulaciones, carga histórica con el Excel de 43 columnas, estado de correos, exportaciones y acceso a seleccionados.

El panel administrativo usa un menú lateral en escritorio, con la sección
actual resaltada, y navegación reorganizada en móvil. Mantiene los colores
institucionales UC, las tablas con desplazamiento horizontal y las mismas
operaciones de gestión. El selector de período se aplica con **Ver período**.

En desarrollo local, reCAPTCHA se omite si no hay clave secreta configurada. No uses datos reales en este entorno.

## Configuración para uso real

No subas `.env`, `private/`, `public/uploads/`, planillas con datos personales
ni documentos internos.

### Producción

Antes de habilitar postulaciones, completa `.env` con valores entregados por la Universidad:

- `NODE_ENV=production`
- `SESSION_SECRET`: secreto aleatorio de al menos 32 caracteres.
- `TRUST_PROXY=true` si HTTPS termina en un proxy inverso autorizado.
- `HOST=127.0.0.1` para aceptar conexiones solo desde el proxy inverso local.
- `ADMIN_EMAIL`: correo autorizado para coordinación.
- `ADMIN_PASSWORD_HASH`: hash bcrypt, nunca la contraseña en texto plano.
- `PUBLIC_BASE_URL`: URL HTTPS pública que recibirán el postulante y el recomendador en sus correos.
- `TRM_PERIOD_ID` y `TRM_PERIOD_LABEL`: período visible y su identificador interno. El valor inicial `26` / `TRM I 2027` es un supuesto y debe confirmarse con coordinación antes de producción.
- `STUDENT_EMAIL_MODE`: `acknowledgment` (predeterminado) envía un agradecimiento sin activación de cuenta. La fecha y el canal de resultados no se anuncian hasta confirmación de coordinación. La plantilla se edita en «Edición del sitio», campo «Agradecimiento sin activación». No modifica confirmaciones históricas.
- `SEND_RECOMMENDATION_ON_REGISTRATION`: con `STUDENT_EMAIL_MODE=confirmation`, `true` (predeterminado) envía ambos correos al registrarse; `false` envía la solicitud al profesor cuando el estudiante confirma su cuenta. En modalidad `acknowledgment` la solicitud al profesor siempre se envía al registrarse para no depender de una activación inexistente.
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASSWORD`: cuenta SMTP autorizada para enviar los correos TRM.
- `RECAPTCHA_SITE_KEY` y `RECAPTCHA_SECRET_KEY`: claves válidas para el dominio publicado.

Genera el hash inicial de la contraseña administrativa con:

```powershell
npm run admin:hash-password
```

Ingresa una contraseña de al menos 12 caracteres y copia el hash resultante en `ADMIN_PASSWORD_HASH`. No compartas ni guardes la contraseña en el repositorio. El remitente de los correos se configura con `SMTP_FROM`; por defecto usa la dirección TRM definida por el sistema.

El envío de correos no funciona hasta configurar SMTP. En producción, el inicio falla si faltan las claves esenciales o si `PUBLIC_BASE_URL` no es el origen HTTPS público (sin ruta). Nunca desactives la validación del reCAPTCHA en ese entorno.

### Ambiente de pruebas

Con `DEMO_MODE=true`, el sitio queda protegido por el usuario `DEMO_USER` y la contraseña cuyo hash bcrypt está en `DEMO_PASSWORD_HASH`; muestra un aviso de ambiente de revisión y guarda los datos en `private/trm-demo.xlsx`. SMTP y reCAPTCHA son opcionales: los correos solo se envían a `DEMO_SMTP_RECIPIENT` (o a `SMTP_USER` si no se define) y los envíos masivos quedan bloqueados. En este modo `PUBLIC_BASE_URL` puede usar `http://`, por ejemplo con la IP de un servidor interno; la cookie de sesión deja de exigir HTTPS y el navegador no fuerza los recursos a HTTPS. Usa solo datos ficticios.

## Datos y exportaciones

### Prueba SMTP desde el equipo local

Completa en `.env` los valores autorizados por TI UC: `SMTP_HOST`, `SMTP_PORT`,
`SMTP_SECURE`, `SMTP_USER` y `SMTP_PASSWORD`. El remitente predeterminado es
`gestionescolarmat@uc.cl`; la cuenta debe tener permiso para enviar desde él.
No compartas la contraseña por chat ni la guardes en Git.
La autenticación actual usa usuario y contraseña: si TI exige OAuth o relay
sin contraseña, se debe adaptar la integración antes de probar.

Con `NODE_ENV=development` y `DEMO_MODE=false`, ejecuta:

```powershell
npm run smtp:test
```

Indica un correo que controles y confirma escribiendo `ENVIAR`. El comando
verifica la conexión y autenticación y envía exactamente un correo de prueba.
No necesita iniciar la web, no accede al Excel y no dispara correos de postulantes.
No realiza reintentos automáticos. Revisa entrada y spam: la aceptación SMTP
no acredita entrega final. Si falla con `EAUTH`, consulta autenticación/permisos;
con `ETIMEDOUT` o `ECONNECTION`, revisa red, VPN, host y puerto con TI.
No desactives la verificación de certificados para resolver errores TLS.

`SMTP_SECURE=true` corresponde a TLS desde el inicio (habitualmente puerto 465);
`false` permite negociar STARTTLS (habitualmente 587). Usa los valores de TI,
no asumas el servidor a partir de la dirección de correo.

El archivo de datos se crea en `private/trm-data.xlsx` (o en la ruta indicada por `DATA_FILE`). No se sirve como contenido público ni se incluye en el repositorio. Contiene datos personales, hashes de contraseñas y hashes de enlaces privados: limita el acceso a la carpeta y configura respaldos protegidos.

En `/admin`, la coordinación puede:

1. Importar postulaciones históricas con los encabezados de 43 columnas, asignándolas al período seleccionado. Esta carga agrega registros, no reemplaza los existentes y no envía correos.
2. Descargar las postulaciones y respuestas de recomendación en el formato de 43 columnas.
3. Cargar el Excel de seleccionados (hoja `21-2027`, encabezados en la fila 3 y 34 columnas).
4. Descargar los seleccionados en el mismo formato de 34 columnas.

La carga histórica valida encabezados y RUT; si encuentra un RUT duplicado en el archivo o ya registrado para el período, no importa ninguna fila. La carga de seleccionados sigue reemplazando la lista de seleccionados, sin modificar postulaciones. Ambos formatos tienen límite de 8 MB y 5.000 filas.

Desde el listado de Postulaciones, la coordinación puede preparar un envío masivo a los correos pendientes o marcar hasta 200 registros y elegir estudiantes, profesores o ambos. Antes de enviar se muestra la lista exacta de destinatarios y se solicita confirmación explícita. Se envían hasta 400 mensajes por operación, suficientes para enviar a estudiantes y profesores de 200 registros marcados; los mensajes aceptados por SMTP actualizan su estado y los fallidos se pueden revisar antes de reintentar. En el modo «todos pendientes» no se repiten correos ya enviados; al marcar registros, se puede reenviar la solicitud al profesor mientras la recomendación siga pendiente. El envío masivo desde Seleccionados queda pendiente para una etapa posterior.

El correo de estudiante usa el agradecimiento vigente sin enlace de activación. La solicitud al profesor conserva el texto de recomendación y crea un enlace único; al reenviar se invalida el enlace anterior de esa postulación. El envío masivo se inicia manualmente desde el panel, no es un programador ni una tarea recurrente.

El correo de contacto necesita la misma configuración SMTP que los correos de postulación. En desarrollo local, el envío falla de forma explícita si SMTP no está configurado.

El valor `PT` de la exportación de 43 columnas queda vacío: la especificación no define su fórmula. No se debe completar con una suma asumida.

## Límites operacionales

- Mantén una sola instancia de la aplicación: las escrituras Excel se serializan dentro de un único proceso, pero no se coordinan entre varios procesos o servidores.
- No abras ni edites `trm-data.xlsx` mientras la aplicación esté escribiendo.
- La sesión administrativa vive en memoria y se pierde al reiniciar el servidor; esta solución es temporal y no está preparada para alta disponibilidad.
- Respalda el libro privado de forma segura y verifica que puedas restaurarlo antes de recibir postulaciones reales.

## Verificación

```powershell
npm test
npm audit
```

Las pruebas usan datos ficticios y un remitente simulado; no envían correos reales.
