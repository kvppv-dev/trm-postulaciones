import assert from "node:assert/strict";
import test from "node:test";
import { createMailer } from "../src/services/mailer.js";

const env = { SMTP_HOST: "smtp.example.test", SMTP_USER: "test", SMTP_PASSWORD: "fake" };
const details = {
  application: {
    nombre: "Estudiante Prueba",
    nombre_profesor: "Profesor Prueba",
    email: "student@example.test",
    email_profesor: "teacher@example.test"
  },
  studentConfirmationUrl: "https://example.test/confirmar/token",
  recommendationUrl: "https://example.test/recomendacion/token"
};

test("el correo predeterminado agradece sin activación y mantiene la carta confidencial", async () => {
  const messages = [];
  const mailer = createMailer(env, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  const result = await mailer.sendApplicationEmails({
    ...details,
    templates: { studentBody: "Plantilla histórica: {{url_confirmacion}}" }
  });
  assert.equal(result.studentSent, true);
  assert.equal(result.teacherSent, true);
  assert.equal(messages.length, 2);
  assert.match(messages[0].text, /Estimado\/a Estudiante Prueba/);
  assert.match(messages[0].text, /Hemos recibido tu postulación/);
  assert.doesNotMatch(messages[0].text, /confirmar\/token|activar|enero|Plantilla histórica/);
  assert.match(messages[1].text, /Profesor Prueba/);
  assert.match(messages[1].text, /estrictamente confidencial/);
  assert.ok(messages[1].text.includes(details.recommendationUrl));
});

test("la modalidad de confirmación conserva el enlace y la plantilla publicada", async () => {
  const messages = [];
  const mailer = createMailer({ ...env, STUDENT_EMAIL_MODE: "confirmation" }, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  await mailer.sendApplicationEmails({
    ...details,
    sendRecommendation: false,
    templates: { studentBody: "Hola {{nombre}}: {{url_confirmacion}}" }
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, `Hola Estudiante Prueba: ${details.studentConfirmationUrl}`);
});

test("el reenvío puede enviar solo la solicitud pendiente al profesor", async () => {
  const messages = [];
  const mailer = createMailer(env, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  const result = await mailer.sendApplicationEmails({
    ...details,
    sendStudent: false
  });
  assert.equal(result.studentSent, false);
  assert.equal(result.teacherSent, true);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, details.application.email_profesor);
});

test("el agradecimiento usa su propia plantilla administrable", async () => {
  const messages = [];
  const mailer = createMailer(env, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  await mailer.sendApplicationEmails({
    ...details,
    templates: { studentAcknowledgmentBody: "Gracias, {{nombre}}." }
  });
  assert.equal(messages[0].text, "Gracias, Estudiante Prueba.");
  assert.throws(() => createMailer({ STUDENT_EMAIL_MODE: "invalid" }), /STUDENT_EMAIL_MODE/);
});

test("no marca como enviado un mensaje que el servidor SMTP rechazó", async () => {
  const mailer = createMailer(env, () => ({
    async sendMail() {
      return { accepted: [], rejected: ["student@example.test"], pending: [] };
    }
  }));
  const result = await mailer.sendApplicationEmails({
    ...details,
    sendRecommendation: false
  });
  assert.equal(result.studentSent, false);
  assert.match(result.studentError, /no aceptó/);
});
