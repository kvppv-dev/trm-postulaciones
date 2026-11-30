import assert from "node:assert/strict";
import test from "node:test";
import bcrypt from "bcryptjs";
import request from "supertest";
import { createApp } from "../src/app.js";
import { verifyCaptcha } from "../src/services/captcha.js";
import { createMailer } from "../src/services/mailer.js";
import { validateDemoConfiguration } from "../src/services/demo-access.js";

test("la demo requiere credenciales y protege páginas, API y recursos", async () => {
  assert.throws(() => validateDemoConfiguration({ DEMO_MODE: "true" }), /DEMO_USER/);
  const env = {
    NODE_ENV: "production",
    DEMO_MODE: "true",
    DEMO_USER: "revision",
    DEMO_PASSWORD_HASH: await bcrypt.hash("demo-test-password", 4),
    SESSION_SECRET: "demo-test-session-secret-with-more-than-32-characters"
  };
  const app = createApp({
    env,
    store: {
      async listContent() { return []; },
      async listUsers() { return []; },
      async listPeriods() { return []; }
    },
    schoolCatalog: { search() { return []; } },
    mailer: createMailer(env)
  });
  for (const url of ["/", "/admin/login", "/api/colegios?q=liceo", "/css/app.css"]) {
    const response = await request(app).get(url);
    assert.equal(response.status, 401);
    assert.match(response.headers["www-authenticate"], /Basic/);
  }
  assert.equal((await request(app).get("/healthz")).status, 200);
  assert.equal((await request(app).get("/").auth("revision", "incorrecta")).status, 401);
  const page = await request(app).get("/").auth("revision", "demo-test-password");
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.text, /Ambiente de revisión TRM/);
  const loginPage = await request(app).get("/admin/login").auth("revision", "demo-test-password");
  assert.equal(loginPage.status, 200);
  assert.doesNotMatch(loginPage.text, /Ambiente de revisión TRM/);
  const formPage = await request(app).get("/postular").auth("revision", "demo-test-password");
  assert.equal(formPage.status, 200);
  assert.doesNotMatch(formPage.text, /reCAPTCHA (?:desactivado|no está configurado|está desactivado|está activo)/);
  assert.match(formPage.text, /Correos desactivados: falta configurar SMTP/);
  assert.equal(page.headers["cache-control"], "no-store");
  assert.equal(page.headers["x-robots-tag"], "noindex, nofollow");
});

test("la demo nunca envía correos aunque existan credenciales SMTP", async () => {
  const env = {
    DEMO_MODE: "true",
    NODE_ENV: "production",
    SMTP_HOST: "smtp.invalid",
    SMTP_USER: "test",
    SMTP_PASSWORD: "test"
  };
  const mailer = createMailer(env);
  assert.equal(mailer.isConfigured, false);
  await assert.rejects(mailer.sendContactEmail({}), /desactivado/);
  const results = await mailer.sendApplicationEmails({
    application: { nombre: "Prueba", nombre_profesor: "Profesor" },
    studentConfirmationUrl: "https://example.test/confirmar",
    recommendationUrl: "https://example.test/recomendacion"
  });

  assert.equal(results.studentSent, false);
  assert.equal(results.teacherSent, false);
  assert.match(results.studentError, /desactivado/);
  assert.equal(await verifyCaptcha("", "", env), true);
  await assert.rejects(verifyCaptcha("", "", { NODE_ENV: "production" }), /no está configurado/);
});

test("la prueba SMTP de la demo solo permite el destinatario configurado", async () => {
  const messages = [];
  const env = {
    DEMO_MODE: "true",
    NODE_ENV: "production",
    SMTP_HOST: "smtp.invalid",
    SMTP_USER: "test",
    SMTP_PASSWORD: "test",
    DEMO_SMTP_RECIPIENT: "test-recipient@example.test"
  };
  const mailer = createMailer(env, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  const result = await mailer.sendApplicationEmails({
    application: {
      nombre: "Prueba",
      nombre_profesor: "Profesor",
      email: "test-recipient@example.test",
      email_profesor: "test-recipient@example.test"
    },
    studentConfirmationUrl: "",
    recommendationUrl: "https://example.test/recomendacion"
  });

  assert.equal(mailer.isConfigured, true);
  assert.equal(result.studentSent, true);
  assert.equal(result.teacherSent, true);
  assert.equal(messages.length, 2);
  assert.ok(messages.every((message) => message.to === "test-recipient@example.test"));
  await assert.rejects(
    mailer.sendStudentAcknowledgmentEmail({
      application: { email: "other@example.test", nombre: "No autorizado" }
    }),
    /destinatario de prueba autorizado/
  );
});

test("la demo usa SMTP_USER como destinatario de prueba si no hay una lista explícita", async () => {
  const messages = [];
  const env = {
    DEMO_MODE: "true",
    SMTP_HOST: "smtp.invalid",
    SMTP_USER: "test-recipient@example.test",
    SMTP_PASSWORD: "test"
  };
  const mailer = createMailer(env, () => ({
    async sendMail(message) {
      messages.push(message);
      return { accepted: [message.to], rejected: [], pending: [] };
    }
  }));
  await mailer.sendStudentAcknowledgmentEmail({
    application: { email: "test-recipient@example.test", nombre: "Prueba" }
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].to, env.SMTP_USER);
  await assert.rejects(
    mailer.sendStudentAcknowledgmentEmail({
      application: { email: "other@example.test", nombre: "No autorizado" }
    }),
    /destinatario de prueba autorizado/
  );
});

test("la demo informa cuando hay un destinatario de prueba configurado", async () => {
  const env = {
    NODE_ENV: "production",
    DEMO_MODE: "true",
    DEMO_USER: "revision",
    DEMO_PASSWORD_HASH: await bcrypt.hash("demo-test-password", 4),
    SESSION_SECRET: "demo-test-session-secret-with-more-than-32-characters",
    SMTP_HOST: "smtp.invalid",
    SMTP_USER: "test-recipient@example.test",
    SMTP_PASSWORD: "test"
  };
  const app = createApp({
    env,
    store: {
      async listContent() { return []; },
      async listUsers() { return []; },
      async listPeriods() { return []; }
    },
    schoolCatalog: { search() { return []; } },
    mailer: createMailer(env, () => ({
      async sendMail(message) {
        return { accepted: [message.to], rejected: [], pending: [] };
      }
    }))
  });
  const page = await request(app).get("/postular").auth("revision", "demo-test-password");
  assert.equal(page.status, 200);
  assert.match(page.text, /Correo habilitado solo para el destinatario de prueba autorizado/);
  assert.doesNotMatch(page.text, /Correos desactivados/);
});

test("la demo por HTTP no exige HTTPS en la cookie ni en los recursos", async () => {
  const passwordHash = await bcrypt.hash("demo-test-password", 4);
  async function loginPage(publicBaseUrl) {
    const env = {
      NODE_ENV: "production",
      DEMO_MODE: "true",
      DEMO_USER: "revision",
      DEMO_PASSWORD_HASH: passwordHash,
      SESSION_SECRET: "demo-test-session-secret-with-more-than-32-characters",
      TRUST_PROXY: "true",
      PUBLIC_BASE_URL: publicBaseUrl
    };
    const app = createApp({
      env,
      store: {
        async listContent() { return []; },
        async listUsers() { return []; },
        async listPeriods() { return []; }
      },
      schoolCatalog: { search() { return []; } },
      mailer: createMailer(env)
    });
    return request(app)
      .get("/admin/login")
      .set("X-Forwarded-Proto", publicBaseUrl.startsWith("https:") ? "https" : "http")
      .auth("revision", "demo-test-password");
  }

  const http = await loginPage("http://10.0.0.5");
  assert.equal(http.status, 200);
  assert.doesNotMatch(http.headers["set-cookie"].join(";"), /Secure/i);
  assert.doesNotMatch(http.headers["content-security-policy"], /upgrade-insecure-requests/);

  const https = await loginPage("https://trm.example.test");
  assert.equal(https.status, 200);
  assert.match(https.headers["set-cookie"].join(";"), /Secure/i);
  assert.match(https.headers["content-security-policy"], /upgrade-insecure-requests/);
});

test("la demo con reCAPTCHA configurado exige y verifica el token en Google", async (t) => {
    const env = {
      NODE_ENV: "production",
      DEMO_MODE: "true",
      RECAPTCHA_SITE_KEY: "test-site-key",
      RECAPTCHA_SECRET_KEY: "test-secret-key"
    };
    const calls = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      calls.push({ url, options });
      return { ok: true, async json() { return { success: options.body.get("response") === "valid-token" }; } };
    });
    assert.equal(await verifyCaptcha("", "", env), false);
    assert.equal(calls.length, 0);
    assert.equal(await verifyCaptcha("invalid-token", "", env), false);
    assert.equal(await verifyCaptcha("valid-token", "127.0.0.1", env), true);
    assert.equal(calls[1].url, "https://www.google.com/recaptcha/api/siteverify");
    assert.equal(calls[1].options.body.get("secret"), env.RECAPTCHA_SECRET_KEY);
    assert.equal(calls[1].options.body.get("remoteip"), "127.0.0.1");
  });
