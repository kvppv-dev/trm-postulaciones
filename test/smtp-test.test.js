import assert from "node:assert/strict";
import test from "node:test";
import { sendSmtpTest } from "../src/services/smtp-diagnostic.js";

const env = {
  NODE_ENV: "development",
  SMTP_HOST: "smtp.example.test",
  SMTP_USER: "test",
  SMTP_PASSWORD: "fake-test-password"
};

test("la prueba SMTP verifica y envía un único correo con el remitente TRM", async () => {
  const calls = [];
  const result = await sendSmtpTest(env, "recipient@example.test", () => ({
    async verify() { calls.push("verify"); },
    async sendMail(message) {
      calls.push(message);
      return { accepted: ["recipient@example.test"], rejected: [], messageId: "test-id" };
    },
    close() { calls.push("close"); }
  }));
  assert.equal(result.messageId, "test-id");
  assert.equal(calls.length, 3);
  assert.equal(calls[0], "verify");
  assert.equal(calls[1].to, "recipient@example.test");
  assert.equal(calls[1].text, "Correo de prueba");
  assert.match(calls[1].from, /gestionescolarmat@uc.cl/);
  assert.equal(calls[2], "close");
});

test("la prueba SMTP rechaza demo, producción, configuración inválida y múltiples destinatarios", async () => {
  const factory = () => { throw new Error("No debe conectar"); };
  for (const [configuration, recipient] of [
    [{ ...env, DEMO_MODE: "true" }, "test@example.test"],
    [{ ...env, NODE_ENV: "production" }, "test@example.test"],
    [{ ...env, SMTP_PASSWORD: "" }, "test@example.test"],
    [{ ...env, SMTP_PORT: "invalid" }, "test@example.test"],
    [{ ...env, SMTP_SECURE: "invalid" }, "test@example.test"],
    [env, "one@example.test,two@example.test"],
    [env, "invalid"]
  ]) {
    await assert.rejects(sendSmtpTest(configuration, recipient, factory), (error) =>
      error.message !== "No debe conectar");
  }
});

test("un fallo de autenticación impide el envío y cierra el transporte", async () => {
  let closed = false;
  await assert.rejects(sendSmtpTest(env, "test@example.test", () => ({
    async verify() { throw new Error("Authentication failed"); },
    async sendMail() { assert.fail("No debe enviar"); },
    close() { closed = true; }
  })), /Authentication failed/);
  assert.equal(closed, true);
});

test("el rechazo de un destinatario no se informa como éxito", async () => {
  await assert.rejects(sendSmtpTest(env, "test@example.test", () => ({
    async verify() {},
    async sendMail() { return { accepted: [], rejected: ["test@example.test"] }; },
    close() {}
  })), /no aceptó/);
});
