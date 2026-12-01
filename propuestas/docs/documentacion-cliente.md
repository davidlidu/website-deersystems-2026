# Documentación del cliente

En la página de cada cliente, la pestaña **Documentación** (solo el administrador) reúne todo lo que es del cliente y no de una tarea: contratos, RUT y cámara de comercio, documentos legales, presentaciones, propuestas, facturación y documentos técnicos o de accesos.

## Agregar documentos

Antes de agregar, eliges la **categoría** y si el documento es **de un proyecto** o **general del cliente**.

- **⬆ Subir archivos:** uno o varios, hasta 50 MB cada uno. Se guardan en Drive, en *DeerSystems Partners / {Cliente} / Documentación*.
- **📁 Desde mi Drive:** abre el selector de Google y enlaza archivos que ya tienes. No se copian. Si los quitas de aquí, siguen en tu Drive.

La categoría y el proyecto de cada documento se cambian en la lista. Los filtros por categoría y por proyecto (o «Generales del cliente») ayudan a encontrarlos.

## Enviar por correo

Marca uno o varios documentos y usa **✉ Enviar por correo**, o el botón **Enviar** de cada fila. Puedes cambiar Para, CC, asunto y mensaje, que viene con tu marca.

- Los documentos van como adjuntos, hasta 18 MB en total.
- Los Documentos, Hojas y Presentaciones de Google se envían en PDF.

## Quitar

- Lo que subiste va a la papelera de Drive y se puede recuperar por 30 días.
- Lo enlazado solo sale de la lista: sigue en tu Drive.

## API (solo el administrador)

| Ruta | Para qué |
|---|---|
| `GET /api/clients/:id/documents` | Documentos del cliente |
| `POST /api/clients/:id/documents?filename=&category=&projectId=` | Subir (cuerpo: el archivo) |
| `POST /api/clients/:id/documents/drive` | Enlazar desde Drive (`{fileIds, category, projectId}`) |
| `PATCH /api/client-documents/:id` | `{category, projectId, name, note}` |
| `DELETE /api/client-documents/:id` | Quitar |
| `GET /api/client-documents/:id/download` | Descargar |
| `POST /api/client-documents/send` | Enviar (`{ids, to, cc, subject, message}`) |

Datos: tabla `client_documents` (en `src/partners/clientDocs.ts`). Categorías: `contrato`, `rut`, `legal`, `presentacion`, `propuesta`, `factura`, `tecnico`, `otro`.
