import { createSmtpTransport, DEFAULT_FROM } from "./smtp-transport.js";
import { publicContent } from "./site-content.js";

export function studentRequiresConfirmation(env) {
  const mode = env.STUDENT_EMAIL_MODE || "acknowledgment";
  if (!["acknowledgment", "confirmation"].includes(mode)) {
    throw new Error("STUDENT_EMAIL_MODE debe ser acknowledgment o confirmation.");
  }
  return mode === "confirmation";
}

function recommendationText(application, recommendationUrl) {
  return [
    "Pontificia Universidad Católica de Chile",
    "Facultad de Matemáticas",
    "Taller de Razonamiento Matemático",
    "Solicitud de carta de recomendación",
    "",
    `Estimado/a ${application.nombre_profesor},`,
    "",
    `El(la) estudiante ${application.nombre} está postulando al Taller de Razonamiento Matemático organizado por la Pontificia Universidad Católica de Chile y lo(a) seleccionó a usted como recomendador. Le pedimos que por favor complete el formulario en línea a más tardar el día 09-04-2027 a las 23:59 hrs.`,
    "",
    "La información proporcionada es estrictamente confidencial. El(la) postulante no tendrá acceso a ella.",
    "",
    `Para completar el proceso, ingrese al siguiente enlace: ${recommendationUrl}`,
    "",
    "Si necesita más información no dude en contactarnos al correo trm@mat.uc.cl",
    "Agradecemos su tiempo y disposición",
    "Atentamente, Comité organizador"
  ].join("\n");
}

function renderTemplate(template, values) {
  return template.replace(/\{\{([a-z_]+)\}\}/g, (_match, key) => values[key] || "");
}

export function createMailer(env = process.env, transportFactory = createSmtpTransport) {
  const confirmationRequired = studentRequiresConfirmation(env);
  const demoRecipient = String(
    env.DEMO_SMTP_RECIPIENT || (env.DEMO_MODE === "true" ? env.SMTP_USER : "")
  ).trim().toLowerCase();
  const validDemoRecipient =
    /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(demoRecipient);
  const hasSmtpCredentials = Boolean(env.SMTP_HOST && env.SMTP_USER && env.SMTP_PASSWORD);
  const configured = hasSmtpCredentials &&
    (env.DEMO_MODE !== "true" || validDemoRecipient);
  const transporter = configured
    ? transportFactory(env)
    : null;

  async function send({ to, subject, text, replyTo }) {
    if (env.DEMO_MODE === "true") {
      if (!validDemoRecipient) {
        throw new Error("El SMTP de la demo está desactivado: falta un destinatario de prueba autorizado.");
      }
      if (to.trim().toLowerCase() !== demoRecipient) {
        throw new Error("La demo solo permite enviar al destinatario de prueba autorizado.");
      }
    }
    if (!transporter) throw new Error("SMTP no está configurado.");
    const result = await transporter.sendMail({
      from: env.SMTP_FROM || DEFAULT_FROM,
      to,
      subject,
      text,
      ...(replyTo ? { replyTo } : {})
    });
    const accepted = result.accepted?.some((address) =>
      String(typeof address === "string" ? address : address.address).toLowerCase() === to.toLowerCase()
    );
    if (!accepted || result.rejected?.length || result.pending?.length) {
      throw new Error("El servidor SMTP no aceptó el destinatario.");
    }
    return result;
  }

  async function sendContactEmail({ name, lastname, email, phone, message, recipient = "trm@mat.uc.cl" }) {
    await send({
      to: recipient,
      replyTo: email,
      subject: "[MATUC - TRM] Consulta de contacto",
      text: [
        `Nombre: ${name} ${lastname}`,
        `Correo: ${email}`,
        `Teléfono: ${phone || "No informado"}`,
        "",
        "Consulta:",
        message
      ].join("\n")
    });
  }

  async function sendRecommendationEmail({
    application,
    recommendationUrl,
    templates = {}
  }) {
    await send({
      to: application.email_profesor,
      subject:
        templates.teacherSubject ||
        "[MATUC - Taller de Razonamiento Matemático] Solicitud de carta de recomendación",
      text: templates.teacherBody
        ? renderTemplate(templates.teacherBody, {
            nombre_profesor: application.nombre_profesor,
            nombre: application.nombre,
            url_recomendacion: recommendationUrl
          })
        : recommendationText(application, recommendationUrl)
    });
  }

  async function sendStudentAcknowledgmentEmail({ application, templates = {} }) {
    await send({
      to: application.email,
      subject:
        templates.studentSubject ||
        "[MATUC - Taller de Razonamiento Matemático] Registro Inicial para Estudiantes",
      text: renderTemplate(
        templates.studentAcknowledgmentBody ||
          publicContent({}, "email.student.acknowledgmentBody"),
        { nombre: application.nombre }
      )
    });
  }

  return {
    isConfigured: configured,
    sendContactEmail,
    sendRecommendationEmail,
    sendStudentAcknowledgmentEmail,
    async sendApplicationEmails({
      application,
      studentConfirmationUrl,
      recommendationUrl,
      sendStudent = true,
      sendRecommendation = true,
      templates = {}
    }) {
      const results = await Promise.allSettled([
        sendStudent
          ? confirmationRequired
            ? send({
                to: application.email,
                subject:
                  templates.studentSubject ||
                  "[MATUC - Taller de Razonamiento Matemático] Registro Inicial para Estudiantes",
                text: renderTemplate(
                  templates.studentBody || publicContent({}, "email.student.body"),
                  {
                    nombre: application.nombre,
                    url_confirmacion: studentConfirmationUrl
                  }
                )
              })
            : sendStudentAcknowledgmentEmail({ application, templates })
          : Promise.resolve(),
        sendRecommendation
          ? sendRecommendationEmail({ application, recommendationUrl, templates })
          : Promise.resolve()
      ]);

      return {
        studentSent: sendStudent && results[0].status === "fulfilled",
        studentError:
          sendStudent && results[0].status === "rejected" ? results[0].reason.message : "",
        teacherSent: sendRecommendation && results[1].status === "fulfilled",
        teacherDeferred: !sendRecommendation,
        teacherError:
          sendRecommendation && results[1].status === "rejected" ? results[1].reason.message : ""
      };
    }
  };
}
