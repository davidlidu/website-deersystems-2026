# Documentación del cliente

En la página de cada cliente, la pestaña **Documentación** reúne todo lo que es del cliente y no de una tarea: contratos, RUT y cámara de comercio, documentos legales, presentaciones, propuestas, facturación y documentos técnicos o de accesos.

## Agregar documentos

Antes de agregar, eliges la **categoría** y si el documento es **de un proyecto** o **general del cliente**.

- **⬆ Subir archivos:** uno o varios, hasta 50 MB cada uno. Se guardan en Drive, en *DeerSystems Partners / {Cliente} / Documentación*.
- **📁 Desde mi Drive:** abre el selector de Google y enlaza archivos que ya tienes. No se copian. Si los quitas de aquí, siguen en tu Drive.

La categoría y el proyecto de cada documento se cambian en la lista. Los filtros por categoría y por proyecto (o «Generales del cliente») ayudan a encontrarlos.

## El cliente también entra

En su espacio, el cliente tiene la sección **Documentación**:

- **Sube** lo que se le pida (RUT, cámara de comercio, contratos firmados, accesos, logos…) con su categoría y, si quiere, el proyecto. Se guarda en la misma carpeta de Drive y te llega el aviso «El cliente sube un documento». En tu lista queda marcado como **Subido por el cliente**.
- **Ve** solo lo compartido: lo que él subió y lo que tú marques con **El cliente lo ve** (al subir, con la casilla «Visible para el cliente», o después en cada documento). Lo demás es solo para ti.
- **Abre y descarga** los documentos desde el portal, sin necesitar acceso a tu Drive. Solo cambia o quita lo que él subió. No envía correos ni enlaza desde Drive.
- Una persona del cliente con acceso limitado a algunos proyectos solo ve los documentos generales y los de sus proyectos.
- El equipo de DeerSystems no ve esta sección.

## Enviar por correo

Marca uno o varios documentos y usa **✉ Enviar por correo**, o el botón **Enviar** de cada fila. Puedes cambiar Para, CC, asunto y mensaje, que viene con tu marca.

- Los documentos van como adjuntos, hasta 18 MB en total.
- Los Documentos, Hojas y Presentaciones de Google se envían en PDF.

## Enlace público (sin iniciar sesión)

En cada documento, **🔗 Enlace público** crea un enlace `https://partners.deersystems.net/d/{token}` y lo copia. Quien lo tenga ve el documento (PDF, HTML, imágenes y archivos de Google en PDF) o lo descarga, sin cuenta ni sesión. Con `?descargar` siempre se descarga.

- **🔗 Copiar enlace** vuelve a copiar el que ya existe; **✕** lo quita y el enlace enviado deja de funcionar.
- Los enlaces del portal (`/api/client-documents/:id/view`) siguen pidiendo sesión: si alguien los abre sin haber entrado, va al login y de vuelta al documento.

## Quitar

- Lo que subiste va a la papelera de Drive y se puede recuperar por 30 días.
- Lo enlazado solo sale de la lista: sigue en tu Drive.

## API

| Ruta | Para qué |
|---|---|
| `GET /api/clients/:id/documents` | Documentos del cliente (el cliente: solo los compartidos) |
| `POST /api/clients/:id/documents?filename=&category=&projectId=&visibility=` | Subir (cuerpo: el archivo). También el cliente, en su propio espacio |
| `POST /api/clients/:id/documents/drive` | Enlazar desde Drive (`{fileIds, category, projectId}`) |
| `PATCH /api/client-documents/:id` | `{category, projectId, name, note, visibility}` (el cliente: solo lo suyo, sin `visibility`) |
| `DELETE /api/client-documents/:id` | Quitar |
| `GET /api/client-documents/:id/download` | Descargar |
| `POST /api/client-documents/:id/share` · `DELETE …/share` | Crear (o devolver) y quitar el enlace público |
| `GET /d/{token}` | Documento con enlace público, sin sesión (`?descargar` para descargar) |
| `POST /api/client-documents/send` | Enviar (`{ids, to, cc, subject, message}`) |

Enlazar desde Drive, enviar por correo y el enlace público son solo del administrador.

Datos: tabla `client_documents` (`visibility` internal/shared, `author_kind` owner/client, `share_token` del enlace público) (en `src/partners/clientDocs.ts`). Categorías: `contrato`, `rut`, `legal`, `presentacion`, `propuesta`, `factura`, `tecnico`, `otro`.
