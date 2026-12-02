# Cierre del proyecto y encuesta de satisfacción

Cuando todas las tareas de un proyecto están completadas (100 %), en la cabecera del proyecto aparece, solo para el administrador, el aviso **«El proyecto llegó al 100 %»** con el botón **Preparar el cierre**.

## 1. La encuesta según la modalidad

Partners detecta la modalidad del proyecto a partir de su nombre, el alcance aprobado, la opción aprobada, las tareas y los cobros mensuales. Toma las dos modalidades que más pesan y suma «Proyecto compartido» si el equipo del proyecto incluye personas del cliente. Puedes marcar o desmarcar modalidades: cada una suma sus preguntas.

| Modalidad | Qué se pregunta |
|---|---|
| **Sitio web o tienda en línea** | Si refleja la marca · facilidad para administrar el contenido · experiencia y velocidad en el celular · si ya ve resultados (contactos, ventas) |
| **Software a la medida** | Si cubre los procesos acordados · facilidad de uso para el equipo · capacitación y documentación · estabilidad desde la salida en vivo · cuánto del equipo ya lo usa |
| **Automatización e IA** | Tiempo que ahorra a la semana · acierto de las respuestas o acciones de la IA · confianza para que trabaje sola · qué otro proceso automatizar |
| **Marketing digital** | Resultados frente a lo esperado · claridad de los reportes · recomendaciones y estrategia |
| **Migración o traspaso** | Continuidad de la operación · datos, archivos y accesos completos · control de sus activos |
| **Soporte o mantenimiento** | Tiempos de respuesta · solución de ajustes y problemas · si quiere continuar (mensual, bolsa de horas…) |
| **Proyecto compartido** | Claridad de las responsabilidades de cada parte · revisiones y aprobaciones de entregas · si su equipo quedó preparado para seguir solo |

Todas las encuestas incluyen además:

- **Experiencia general:** satisfacción (1 a 5), recomendación de 0 a 10 (NPS), si recibió lo acordado, tiempos, comunicación, calidad y utilidad de Partners para seguir el proyecto.
- **Cierre:** lo que más valoró, qué mejorar, en qué le gustaría que lo acompañáramos después (las opciones dependen de la modalidad), permiso para publicar un testimonio y el texto del testimonio.

Son unas 15 a 25 preguntas, unos 3 minutos. La encuesta es un formulario de Partners: el cliente la responde en su enlace, se guarda mientras responde, y las respuestas quedan en **Clientes → el cliente → Formularios**.

## 2. El correo de cierre

Viene con tu marca y un borrador que puedes editar:

- saludo con el nombre del contacto;
- cierre oficial del proyecto, con las tareas completadas y las fechas;
- lista de entregas al cliente completadas;
- agradecimiento y recordatorio de que el historial sigue en su espacio;
- invitación a la encuesta;
- al final, el botón **Responder la encuesta (3 minutos)**.

Los destinatarios por defecto son las personas del cliente que ven el proyecto y el correo del cliente. Puedes agregar CC. Al cliente también le llega el aviso en su espacio. Con **Marcar el proyecto como finalizado**, el proyecto pasa a *Finalizado* al enviar.

Después del envío, el aviso del proyecto muestra cuándo se envió, a quién y el estado de la encuesta (sin responder, la está respondiendo o respondida). Queda en la bitácora del proyecto.

## API (solo el administrador)

| Ruta | Para qué |
|---|---|
| `GET /api/projects/:id/closing` | Si está al 100 %, modalidades detectadas, preguntas por modalidad, borrador del correo y estado del cierre |
| `POST /api/projects/:id/closing` | Enviar (`{modalities, to, cc, subject, message, finalize}`) |

Código: `src/partners/closing.ts` (detección, banco de preguntas y envío) y `web/src/pages/project/Closing.tsx`.
