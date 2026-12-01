# Solicitudes de cotización del correo

Partners revisa tu bandeja de Gmail y la IA marca los correos en los que alguien pide una cotización. Te avisa, generas la propuesta y respondes desde Partners **en el mismo hilo del correo**, con el enlace de la propuesta. No hace falta escribir un correo aparte.

## Cómo funciona

1. **Revisión.** Cada 10 minutos, empezando un minuto después de arrancar el servidor, se leen los correos de la bandeja principal de los últimos 3 días. Quedan fuera los que mandas tú, las promociones, las redes sociales, las notificaciones y los foros:
   `in:inbox newer_than:3d -from:me -category:promotions -category:social -category:updates -category:forums`.
   Se procesan hasta 12 correos nuevos por ronda. Los remitentes automáticos (no-reply, mailer-daemon y parecidos) se descartan sin pasar por la IA.
2. **Clasificación.** La IA, con el perfil `propuestas` (solo proveedores privados), decide si el correo es una solicitud de cotización. Si lo es, extrae la empresa, el contacto, el servicio, un resumen y la lista de requerimientos. Si la IA falla, la ronda se detiene y ese correo se reintenta en la siguiente.
3. **Aviso.** Por cada solicitud llega el aviso `quote_request` a la app y por push, con un enlace a *Propuestas → Solicitudes del correo*. Este aviso nunca se manda por correo.
4. **Respuesta.** Va a quien escribió y, **con copia**, a los demás del correo (Para y CC del original, sin tu cuenta): vienen marcados y puedes desmarcar a quien no deba recibirla («Quitar todos» / «Responder a todos»).
    En la solicitud usas **Responder con propuesta**, eliges una o varias propuestas publicadas y revisas el correo. Sale desde tu Gmail como respuesta en el mismo hilo: el asunto lleva «Re:», va con el `threadId` y lleva las cabeceras `In-Reply-To` y `References`. La solicitud queda como *Respondida*, con las propuestas enviadas.

Los correos que la IA marca como «no es cotización» se borran a los 30 días. Solo se guardan para no volver a revisarlos.

## Crear la propuesta desde la solicitud

En la solicitud, **✨ Crear propuesta** ofrece dos caminos:

- **Generarla con IA desde el correo.** Partners vuelve a leer el correo de Gmail con sus adjuntos y se lo pasa completo a la IA (perfil `propuestas`). La IA arma el título, los ítems con lo que incluye cada uno, los opcionales, las condiciones y el plazo. Pone los precios como se explica en *Precios*, abajo. Se abre el editor para que revises, guardes y publiques.
- **Usar una plantilla.** Vas a Plantillas con la solicitud arriba: al usar una plantilla, «Preparada para» viene con la empresa que la pidió y, si quien escribió ya es cliente, queda asignada a ese cliente.

Al publicarla, la propuesta queda enlazada a la solicitud (pasa a *En proceso*) y el botón **Responder el correo con esta propuesta** abre la respuesta en el mismo hilo.

### Actividades, horas y cronograma

Como en el Cotizador 2026, cada ítem de pago único lleva sus **actividades con horas y fase**. Si el correo o los adjuntos ya traen qué hacer y las horas, la IA los copia tal cual; si no, los estima. La propuesta publicada muestra:

- **Detalle**: tabla Actividad · Fase · Horas, con el total de horas y el valor del ítem.
- **Cronograma**: las fases (Semana 1, Semanas 2 a 3…) con las horas de cada una.

Nunca muestra la tarifa por hora ni «costo por hora»: si la IA la escribe en algún texto, se quita. Tampoco cobra por hora: el total de horas va como pago único. En el editor puedes cambiar las actividades, sus horas y las fases; el valor se recalcula.

### Costo de generarla

Antes de generar con IA ves el **costo estimado** (modelo, tokens de entrada con los adjuntos y de salida) y lo apruebas con **Aprobar y generar**. Al terminar se muestra lo que costó de verdad. El modelo es el del perfil *Propuestas* en *Configuración → IA*; para usar Claude Sonnet 5.5 elige `anthropic/claude-sonnet-5.5` en OpenRouter (US$2 por millón de tokens de entrada y US$10 por millón de salida; una propuesta típica sale entre US$0,10 y US$0,25).

### Precios

Igual que en el Cotizador 2026, el desarrollo se cotiza por horas: **precio = horas × tarifa**. La tarifa se configura en *Propuestas → Plantillas → Tarifa por hora* (por defecto $50.000 COP y 20 USD por hora).

1. Si el correo o tus indicaciones dan un precio, se usa ese.
2. Los ítems de pago único (desarrollo, implementación, ajustes): la IA estima las horas y el precio sale de horas × tarifa en la moneda de la propuesta. En el editor ves las horas de cada ítem; al cambiarlas se recalcula el valor.
3. Lo recurrente (servidor, IA por uso, soporte) toma el precio de tus plantillas si hay uno equivalente en la misma moneda; si no, queda en 0.

El cliente nunca ve la tarifa ni las horas: solo los totales.

### Adjuntar desde Drive

Si el cliente compartió un enlace de Drive (un diseño, un brief, una hoja), la IA no lo abre: en **Crear propuesta → 📁 Adjuntar desde Drive** eliges el archivo con el selector de Google y queda con la solicitud. Con el permiso `drive.file`, Partners solo puede leer lo que elijas ahí. Los Documentos y Presentaciones de Google se leen como texto y las Hojas como CSV; los demás archivos siguen las reglas de los adjuntos (abajo). Se pueden quitar desde el mismo cuadro.

### Adjuntos

| Tipo | Cómo lo lee la IA |
|---|---|
| PDF, PNG, JPG, WebP, GIF | Va el archivo tal cual (el modelo lo lee; las imágenes de menos de 15 KB, como logos de la firma, se omiten) |
| Word (.docx), Excel (.xlsx), PowerPoint (.pptx) | Partners saca el texto (Excel fila por fila) |
| .txt, .csv, .md, .json, .html | Como texto |
| .doc, .xls, .ppt antiguos y otros | No se leen; se avisa cuáles quedaron por fuera |

Límites: 8 adjuntos, 10 MB cada uno y 18 MB entre PDF e imágenes. El modelo de IA tiene que aceptar archivos (Gemini sí): si el principal falla y el de respaldo es solo de texto, la IA puede no generar la propuesta.

## Estados

| Estado | Significado |
|---|---|
| Nueva | Llegó y nadie la ha atendido |
| En proceso | Estás preparando la propuesta |
| Respondida | Ya enviaste la propuesta en el hilo |
| Descartada | No la vas a cotizar. Con «Reabrir» vuelve a Nueva |

**No es cotización** sirve para corregir a la IA: el correo sale de la lista.

## Activarlo

1. En *Configuración → Google y correo*, vuelve a conectar Google y acepta el permiso nuevo para leer Gmail (`gmail.readonly`).
2. En Google Cloud Console, en la pantalla de consentimiento, agrega el alcance `gmail.readonly`. Con la app en tipo *Interno* no hace falta verificación.
3. En *Propuestas → Solicitudes del correo* debe estar marcado **Revisar automáticamente**, que viene activo por defecto. **Revisar ahora** fuerza una ronda en el momento.

## API (solo el dueño)

| Ruta | Para qué |
|---|---|
| `GET /api/quote-requests` | Lista y estado de la bandeja (conectada, permiso, última revisión, último error) |
| `GET /api/quote-requests/:id` | Una solicitud con el texto completo del correo |
| `PATCH /api/quote-requests/:id` | `{status}` o `{notQuote: true}` |
| `POST /api/quote-requests/:id/draft` | Borrador de propuesta con IA desde el correo y sus adjuntos (`{notes}`) |
| `POST /api/quote-requests/scan` | Revisar ahora |
| `PUT /api/inbox/settings` | `{enabled}` |
| `POST /api/proposal-templates/:id/publish` con `requestId` | Publica y enlaza la propuesta a la solicitud |
| `POST /api/proposals/send` con `requestId` | Responde la solicitud en su hilo y la marca como respondida |

Datos: tabla `quote_requests` (en `src/partners/inbox.ts`).
