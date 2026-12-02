# Formularios y onboardings

**Clientes → Formularios** crea formularios u onboardings, los envía a un cliente con un enlace propio y guarda lo que responde en su espacio.

## Crear
- **+ Nuevo formulario** o **✨ Crear con IA** (describes para qué es y qué información necesitas; la IA arma secciones y preguntas y tú las ajustas).
- Tipos de campo: título de sección, texto corto, párrafo, correo, teléfono, número, fecha, enlace (URL), selección única, selección múltiple, lista desplegable, sí/no, escala de 1 a 5 y subir archivo. Cada pregunta puede ser obligatoria y llevar una ayuda.
- **El cliente puede subir archivos:** activa una sección de archivos al final. Los campos «Subir archivo» piden un archivo concreto (logo, catálogo…).
- **Archivos permitidos:** solo PNG, JPG, PDF, Excel (.xls, .xlsx) y Word (.doc, .docx), hasta 15 MB cada uno y 40 por formulario. Se revisa el contenido, no solo la extensión.
- **Sección de comentarios** al final (se puede quitar).
- **Vista previa** antes de guardar. **Duplicar** para hacer variantes.

## Enviar
- **Enviar a un cliente:** eliges el cliente y, opcionalmente, el proyecto; puedes enviarlo por correo (con la marca y el botón «Llenar el formulario») o solo crear el enlace para compartirlo por WhatsApp.
- Cada envío guarda una copia del formulario: editarlo después no cambia lo que ya se envió.
- Con proyecto, al cliente también le llega el aviso en el portal (y por push si lo activó).

## El cliente lo llena
- Abre su enlace (`/f/…`) **sin iniciar sesión**. Se guarda solo mientras escribe: puede dejarlo y seguir después con el mismo enlace.
- No puede enviarlo con preguntas obligatorias sin responder. Al enviarlo queda bloqueado; tú lo puedes **Reabrir**.
- En su portal ve sus formularios en **Formularios** (los pendientes arriba).

## Dónde quedan las respuestas
- En **Clientes → Formularios → Enviados a clientes** y en la **ficha del cliente** (sección *Formularios y onboardings*): estado, avance, respuestas, archivos y comentarios.
- Te llega el aviso «Cliente envió «…»» (campana, correo y push).
- **Los archivos van a Google Drive**, en *DeerSystems Partners / {Cliente} / Formularios / {Título del formulario} ({n.º})*. No ocupan espacio en el servidor. Desde Partners solo los descargan tú y el cliente dueño. Si al subir Google no está conectado o falla, el archivo queda en el servidor (`/data/form-files`) y se pasa a Drive solo: al arrancar y luego cada hora. Los que ya estaban en el servidor antes de este cambio también se pasan. Al quitar un archivo o borrar un envío, va a la papelera de Drive.

## Para la IA
Las respuestas quedan ligadas al cliente, junto con sus reuniones, transcripciones, resúmenes, tareas y avances. El conector de Claude (MCP) tiene dos herramientas:

- **get_client_forms**: los formularios del cliente con sus respuestas en texto y la lista de archivos (`fileId`, `driveFileId`, enlace de Drive).
- **get_form_file**: un archivo por su `fileId`. Si es Word, Excel, PowerPoint o texto, devuelve su contenido. Los PDF e imágenes se abren con el conector de **Google Drive** usando `driveFileId`.

## Formularios sugeridos en las reuniones
Al resumir una reunión, la IA también detecta la información que quedó por aclarar o por entregar (datos, accesos, listados, decisiones con opciones, logos, catálogos, documentos) y sugiere **formularios para el cliente**, con sus preguntas y el tipo de cada una. Nunca pide contraseñas. En la reunión aparecen en **Formularios sugeridos para el cliente**: **Crear en Formularios** lo deja listo para revisarlo y enviarlo.

Tablas: `forms`, `form_links`, `form_files`.
