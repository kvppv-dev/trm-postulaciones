import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import bcrypt from "bcryptjs";
import ExcelJS from "exceljs";
import request from "supertest";
import { createApp } from "../src/app.js";
import { calculateRutDv, validateApplication } from "../src/domain/validation.js";
import {
  createApplicationsWorkbook,
  createSelectedWorkbook,
  export34Headers,
  export43Headers,
  importApplicationWorkbook,
  importSelectedWorkbook
} from "../src/services/exporters.js";
import { createWorkbookStore } from "../src/services/workbook-store.js";
import { siteContentFields } from "../src/services/site-content.js";

const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "trm-tests-"));
after(async () => rm(temporaryDirectory, { recursive: true, force: true }));

const store = createWorkbookStore(path.join(temporaryDirectory, "trm-data.xlsx"));
await store.initialize();

const school = {
  id: "1;1101;123",
  rbd: "123",
  name: "LICEO TEST",
  comuna: "IQUIQUE",
  region: "1",
  label: "123-LICEO TEST [ IQUIQUE ]"
};
const schoolCatalog = {
  findById(id) {
    return id === school.id ? school : undefined;
  },
  search(query) {
    return String(query).length >= 3 ? [{ id: school.id, label: school.label }] : [];
  }
};
const mailState = {
  calls: 0,
  latest: null,
  contactCalls: 0,
  latestContact: null,
  bulkStudents: [],
  bulkTeachers: []
};
const mailer = {
  isConfigured: true,
  async sendApplicationEmails(details) {
    mailState.calls += 1;
    mailState.latest = details;
    return {
      studentSent: details.sendStudent !== false,
      studentError: "",
      teacherSent: details.sendRecommendation !== false,
      teacherDeferred: details.sendRecommendation === false,
      teacherError: ""
    };
  },
  async sendContactEmail(details) {
    mailState.contactCalls += 1;
    mailState.latestContact = details;
  },
  async sendStudentAcknowledgmentEmail(details) {
    mailState.bulkStudents.push(details);
  },
  async sendRecommendationEmail(details) {
    mailState.bulkTeachers.push(details);
  }
};
const adminPasswordHash = await bcrypt.hash("test-admin-password-2026", 4);
const env = {
  NODE_ENV: "development",
  SESSION_SECRET: "test-session-secret-with-more-than-thirty-two-characters",
  PUBLIC_BASE_URL: "http://localhost:3000",
  SEND_RECOMMENDATION_ON_REGISTRATION: "false",
  ADMIN_EMAIL: "coordinacion@example.test",
  ADMIN_PASSWORD_HASH: adminPasswordHash
};
const app = createApp({ store, schoolCatalog, mailer, env });

function csrfToken(html) {
  const token = html.match(/name="_csrf" value="([^"]+)"/)?.[1];
  assert.ok(token, "el formulario incluye token CSRF");
  return token;
}

function bulkPlanId(html) {
  const planId = html.match(/name="planId" value="([^"]+)"/)?.[1];
  assert.ok(planId, "la confirmación identifica su plan de envío");
  return planId;
}

function applicationForm(token) {
  return {
    _csrf: token,
    periodo: "26",
    genero: "I",
    rut: "1000005",
    nombre: "Postulante",
    apepat: "Prueba",
    apemat: "",
    dianac: "1",
    mesnac: "1",
    anonac: "2008",
    email: "student@example.test",
    "re-email": "student@example.test",
    contrasena: "temporary-test-password",
    establecimiento_: school.label,
    establecimiento: school.id,
    curso: "2",
    promedio: "6.25",
    carta: "Me interesa participar en el taller.",
    nombre_profesor: "Profesor Prueba",
    email_profesor: "teacher@example.test",
    "re-email_profesor": "teacher@example.test",
    privacy: "true"
  };
}

test("la portada conserva las secciones de la referencia", async () => {
  const response = await request(app).get("/");

  assert.equal(response.status, 200);
  assert.match(response.text, /¿ Quiénes somos\?/);
  assert.match(response.text, /NUEVOS HORARIOS TRM 2027/);
  assert.match(response.text, /Profesores TRM/);
  assert.match(response.text, /Ayudantes TRM/);
  assert.match(response.text, /TRM en 100 palabras/);
  assert.match(response.text, /Galería de imágenes/);
});

test("las rutas públicas de galería, contacto e ingreso no quedan en 404", async () => {
  const [gallery, login, contact] = await Promise.all([
    request(app).get("/galeria/"),
    request(app).get("/login"),
    request(app).get("/contactenos")
  ]);
  assert.equal(gallery.status, 200);
  assert.equal((gallery.text.match(/<img class="gallery-photo/g) || []).length, 14);
  assert.equal(login.status, 200);
  assert.match(login.text, /no forma parte de este sistema temporal/);
  assert.equal(contact.status, 200);
  assert.match(contact.text, /Déjanos tu consulta/);
});

test("por HTTP no se fuerza HTTPS en imágenes ni enlaces; por HTTPS sí", async () => {
  const proxied = createApp({ store, schoolCatalog, mailer, env: { ...env, TRUST_PROXY: "true" } });
  const plain = await request(proxied).get("/").set("X-Forwarded-Proto", "http");
  assert.equal(plain.status, 200);
  assert.doesNotMatch(plain.headers["content-security-policy"], /upgrade-insecure-requests/);
  assert.equal(plain.headers["strict-transport-security"], undefined);

  const secure = await request(proxied).get("/").set("X-Forwarded-Proto", "https");
  assert.match(secure.headers["content-security-policy"], /upgrade-insecure-requests/);
  assert.match(secure.headers["strict-transport-security"], /max-age=/);
});
test("el formulario de contacto valida y envía la consulta al correo TRM", async () => {
  const agent = request.agent(app);
  const page = await agent.get("/contactenos");
  const form = {
    _csrf: csrfToken(page.text),
    name: "Persona",
    lastname: "Prueba",
    email: "persona@example.test",
    phone: "+56912345678",
    message: "Consulta de prueba"
  };
  const response = await agent.post("/contactenos").type("form").send(form);
  assert.equal(response.status, 200);
  assert.match(response.text, /Consulta enviada/);
  assert.equal(mailState.contactCalls, 1);
  assert.equal(mailState.latestContact.email, "persona@example.test");
  assert.equal(mailState.latestContact.message, "Consulta de prueba");

  const invalid = await agent
    .post("/contactenos")
    .type("form")
    .send({ ...form, email: "correo-no-válido" });
  assert.equal(invalid.status, 422);
  assert.equal(mailState.contactCalls, 1);
});

test("RUT se calcula desde el cuerpo, incluyendo dígito K", () => {
  assert.equal(calculateRutDv("12345678"), "12345678-5");
  assert.equal(calculateRutDv("1000005"), "1000005-K");
});

test("la postulación rechaza campos faltantes sin provocar un error del servidor", () => {
  const validation = validateApplication({}, schoolCatalog);
  assert.equal(validation.isValid, false);
  assert.ok(validation.errors.establecimiento_);
});

test("el catálogo local busca por nombre y comuna", () => {
  assert.deepEqual(schoolCatalog.search("LICEO"), [{ id: school.id, label: school.label }]);
  assert.deepEqual(schoolCatalog.search("xy"), []);
});

test("postular registra una solicitud y envía los dos correos una sola vez", async () => {
  const agents = [request.agent(app), request.agent(app)];
  const tokens = await Promise.all(
    agents.map(async (agent) => csrfToken((await agent.get("/postular")).text))
  );
  const responses = await Promise.all(
    agents.map((agent, index) =>
      agent.post("/postular").type("form").send(applicationForm(tokens[index]))
    )
  );

  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [303, 409]
  );
  assert.equal(mailState.calls, 1);
  assert.equal(mailState.latest.application.rutNormalized, "1000005-K");
  assert.equal(mailState.latest.sendRecommendation, true);
  assert.equal(mailState.latest.studentConfirmationUrl, "");
  assert.ok(mailState.latest.templates.studentAcknowledgmentBody.includes("Hemos recibido tu postulación"));

  const records = await store.listApplications();
  assert.equal(records.length, 1);
  assert.equal(records[0].passwordHash === "temporary-test-password", false);
  assert.ok(records[0].studentMailSentAt);
  assert.ok(records[0].teacherMailSentAt);
  assert.equal(records[0].studentTokenHash, "");
  assert.equal(records[0].studentConfirmedAt, "");

  const submitted = responses.find((response) => response.status === 303);
  const receipt = await agents[responses.indexOf(submitted)].get(submitted.headers.location);
  assert.equal(receipt.status, 200);
  assert.match(receipt.text, /Postulación recibida/);
  assert.match(receipt.text, /No necesitas activar una cuenta/);

  const duplicateAgent = request.agent(app);
  const duplicateToken = csrfToken((await duplicateAgent.get("/postular")).text);
  const duplicate = await duplicateAgent
    .post("/postular")
    .type("form")
    .send(applicationForm(duplicateToken));
  assert.equal(duplicate.status, 409);
  assert.equal(mailState.calls, 1);
});

test("el período es configurable y la recomendación puede esperar la confirmación", async () => {
  const deferredStore = createWorkbookStore(path.join(temporaryDirectory, "trm-deferred.xlsx"));
  await deferredStore.initialize();
  const deferredMailState = { application: null, recommendation: null };
  const deferredMailer = {
    async sendApplicationEmails(details) {
      deferredMailState.application = details;
      return {
        studentSent: true,
        studentError: "",
        teacherSent: false,
        teacherDeferred: !details.sendRecommendation,
        teacherError: ""
      };
    },
    async sendRecommendationEmail(details) {
      deferredMailState.recommendation = details;
    }
  };
  const deferredEnv = {
    ...env,
    TRM_PERIOD_ID: "27",
    TRM_PERIOD_LABEL: "TRM II 2027",
    STUDENT_EMAIL_MODE: "confirmation",
    SEND_RECOMMENDATION_ON_REGISTRATION: "false"
  };
  const deferredApp = createApp({
    store: deferredStore,
    schoolCatalog,
    mailer: deferredMailer,
    env: deferredEnv
  });
  const agent = request.agent(deferredApp);
  const page = await agent.get("/postular");
  assert.match(page.text, /value="27"[^>]*>TRM II 2027/);

  const form = applicationForm(csrfToken(page.text));
  form.periodo = "27";
  const registration = await agent.post("/postular").type("form").send(form);
  assert.equal(registration.status, 303);
  assert.equal(deferredMailState.application.sendRecommendation, false);
  assert.equal((await deferredStore.listApplications())[0].recommendationTokenHash, "");
  const receipt = await agent.get(registration.headers.location);
  assert.match(receipt.text, /se enviará cuando confirme su cuenta/);

  const confirmationPath = new URL(deferredMailState.application.studentConfirmationUrl).pathname;
  const confirmations = await Promise.all([
    agent.get(confirmationPath),
    agent.get(confirmationPath)
  ]);
  assert.deepEqual(
    confirmations.map((response) => response.status).sort(),
    [200, 404]
  );
  assert.equal(deferredMailState.recommendation.application.nombre, "Postulante");
  assert.ok((await deferredStore.listApplications())[0].recommendationTokenHash);

  const recommendationPath = new URL(
    deferredMailState.recommendation.recommendationUrl
  ).pathname;
  assert.equal((await agent.get(recommendationPath)).status, 200);
});

test("el recomendador guarda P1–P20 en la postulación asociada", async () => {
  const recommendationToken = new URL(mailState.latest.recommendationUrl).pathname.split("/").pop();
  const agent = request.agent(app);
  const page = await agent.get(`/recomendacion/${recommendationToken}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /Formulario de carta de recomendación/);
  assert.match(page.text, /Nunca/);
  assert.match(page.text, /Siempre/);

  const form = {
    _csrf: csrfToken(page.text),
    establecimiento_: school.label,
    establecimiento: school.id,
    dependencia: "municipal",
    promedio: "6.5"
  };
  for (let question = 1; question <= 20; question += 1) {
    form[`p${question}`] = String((question % 4) + 1);
  }

  const responses = await Promise.all(
    Array.from({ length: 2 }, () =>
      agent.post(`/recomendacion/${recommendationToken}`).type("form").send(form)
    )
  );
  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [200, 404]
  );
  assert.match(
    responses.find((response) => response.status === 200).text,
    /Hemos recibido su carta de recomendación con éxito/
  );

  const [record] = await store.listApplications();
  assert.equal(record.recommendation.answers.p20, 1);
  assert.equal(record.recommendation.teacherAverage, 6.5);
  assert.equal(record.recommendationTokenHash, "");
});

test("los Excel exportados mantienen los encabezados de 43 y 34 columnas", async () => {
  const applications = await store.listApplications();
  assert.equal(export43Headers.length, 43);
  assert.equal(export34Headers.length, 34);

  const applicantBuffer = await createApplicationsWorkbook(applications);
  const applicantWorkbook = new ExcelJS.Workbook();
  await applicantWorkbook.xlsx.load(applicantBuffer);
  const applicantSheet = applicantWorkbook.worksheets[0];
  assert.equal(applicantSheet.rowCount, 2);
  assert.deepEqual(
    export43Headers.map((_, index) => applicantSheet.getRow(1).getCell(index + 1).text),
    export43Headers
  );
  assert.equal(applicantSheet.getRow(2).getCell(21).value, 2);

  const selectedRecord = Object.fromEntries(export34Headers.map((header) => [header, ""]));
  selectedRecord.RUT = "1000005-K";
  selectedRecord.Nombre = "Seleccionado";
  const selectedBuffer = await createSelectedWorkbook([selectedRecord]);
  const selectedRecords = await importSelectedWorkbook(selectedBuffer);
  assert.equal(selectedRecords.length, 1);
  assert.equal(selectedRecords[0].Nombre, "Seleccionado");
  assert.equal(selectedRecords[0].RUT, "1000005-K");
});

test("la planilla histórica de postulaciones se importa y conserva sus 43 campos", async () => {
  const legacyApplication = {
    id: "ficha-antigua-1",
    rutNormalized: "1000005-K",
    email: "student@example.test",
    nombre: "Postulante Histórico",
    apepat: "Prueba",
    apemat: "Apellido",
    curso: "3",
    createdAt: "2026-10-19",
    schoolId: "13;;9200",
    schoolName: "Colegio Histórico",
    schoolComuna: "Santiago",
    email_profesor: "teacher@example.test",
    nombre_profesor: "Profesor Histórico",
    carta: "Motivación histórica",
    recommendation: {
      schoolName: "Colegio Histórico",
      dependency: "particular pagado",
      teacherAverage: "6",
      answers: { p1: "4", p20: "3" },
      submittedAt: "2026-10-22"
    },
    legacyX: "68",
    legacyState: "Postulación Recibida",
    legacyAlumnoConfirma: "Sí",
    legacyPt: "70"
  };
  const buffer = await createApplicationsWorkbook([legacyApplication]);
  const records = await importApplicationWorkbook(buffer);
  assert.equal(records.length, 1);
  assert.equal(records[0].rutNormalized, "1000005-K");
  assert.equal(records[0].nombre, "Postulante Histórico");
  assert.equal(records[0].schoolRbd, "9200");
  assert.equal(records[0].recommendation.answers.p20, "3");
  assert.equal(records[0].recommendation.submittedAt, "2026-10-22");
  assert.equal(records[0].legacyX, "68");
  assert.equal(records[0].legacyPt, "70");

  const duplicateBuffer = await createApplicationsWorkbook([legacyApplication, legacyApplication]);
  await assert.rejects(importApplicationWorkbook(duplicateBuffer), /RUT duplicados dentro del archivo/);
});

test("el panel administra cargas y exportaciones solo tras iniciar sesión", async () => {
  const agent = request.agent(app);
  const blocked = await agent.get("/admin");
  assert.equal(blocked.status, 302);
  assert.equal(blocked.headers.location, "/admin/login");

  const loginPage = await agent.get("/admin/login");
  const login = await agent
    .post("/admin/login")
    .type("form")
    .send({
      _csrf: csrfToken(loginPage.text),
      email: env.ADMIN_EMAIL,
      password: "test-admin-password-2026"
    });
  assert.equal(login.status, 302);
  assert.equal(login.headers.location, "/admin");

  const adminPage = await agent.get("/admin");
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.text, /EXPORTAR A EXCEL · 43 columnas/);
  assert.match(adminPage.text, /Carga masiva de postulantes históricos/);
  assert.match(adminPage.text, /No se envían correos/);
  assert.match(adminPage.text, /class="admin-sidebar"/);
  assert.match(adminPage.text, /href="\/admin" aria-current="page"/);
  assert.match(adminPage.text, /id="admin-main"/);
  assert.match(adminPage.text, /href="\/css\/admin.css"/);
  assert.doesNotMatch(adminPage.text, /temporary-test-password/);

  const selectedRecord = Object.fromEntries(export34Headers.map((header) => [header, ""]));
  selectedRecord.RUT = "1000005-K";
  selectedRecord.Nombre = "Seleccionado";
  const selectedBuffer = await createSelectedWorkbook([selectedRecord]);
  const uploadResponse = await agent
    .post("/admin/seleccionados/cargar")
    .field("_csrf", csrfToken(adminPage.text))
    .attach("archivo", selectedBuffer, {
      filename: "seleccionados.xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
  assert.equal(uploadResponse.status, 302);
  assert.equal((await store.listSelected()).length, 1);

  const importAdminStore = createWorkbookStore(path.join(temporaryDirectory, "application-import.xlsx"));
  const importPassword = "test-admin-password-2026";
  await importAdminStore.initialize({
    administrator: {
      email: "admin-import@example.test",
      passwordHash: await bcrypt.hash(importPassword, 4)
    },
    defaultPeriod: { id: "26", label: "TRM I 2027" }
  });
  const importAdminApp = createApp({ store: importAdminStore, schoolCatalog, mailer, env });
  const importAgent = request.agent(importAdminApp);
  const importLoginPage = await importAgent.get("/admin/login");
  await importAgent
    .post("/admin/login")
    .type("form")
    .send({
      _csrf: csrfToken(importLoginPage.text),
      email: "admin-import@example.test",
      password: importPassword
    });
  const importPage = await importAgent.get("/admin");
  const importBuffer = await createApplicationsWorkbook([{
    id: "ficha-anterior",
    rutNormalized: "1000005-K",
    email: "historic@example.test",
    nombre: "Postulante Histórico",
    apepat: "Prueba",
    apemat: "Apellido",
    curso: "3",
    createdAt: "2026-10-19",
    schoolId: "13;;9200",
    schoolName: "Colegio Histórico",
    schoolComuna: "Santiago",
    email_profesor: "teacher@example.test",
    nombre_profesor: "Profesor Histórico",
    carta: "Motivación histórica",
    recommendation: null
  }]);
  const mailCallsBeforeImport = mailState.calls;
  const imported = await importAgent
    .post("/admin/postulaciones/cargar")
    .field("_csrf", csrfToken(importPage.text))
    .field("period", "26")
    .attach("archivo", importBuffer, {
      filename: "postulaciones-historicas.xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
  assert.equal(imported.status, 302);
  assert.match(imported.headers.location, /importCount=1/);
  const importedRecords = await importAdminStore.listApplications();
  assert.equal(importedRecords.length, 1);
  assert.equal(importedRecords[0].period, "26");
  assert.equal(importedRecords[0].legacyFicha, "ficha-anterior");
  assert.equal(mailState.calls, mailCallsBeforeImport);

  const duplicateImport = await importAgent
    .post("/admin/postulaciones/cargar")
    .field("_csrf", csrfToken(importPage.text))
    .field("period", "26")
    .attach("archivo", importBuffer, {
      filename: "postulaciones-historicas.xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
  assert.match(duplicateImport.headers.location, /importError=/);
  assert.equal((await importAdminStore.listApplications()).length, 1);

  const exportResponse = await agent
    .get("/admin/exportar/seleccionados")
    .buffer(true)
    .parse((response, callback) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => callback(null, Buffer.concat(chunks)));
    });
  assert.equal(exportResponse.status, 200);
  const exportWorkbook = new ExcelJS.Workbook();
  await exportWorkbook.xlsx.load(exportResponse.body);
  assert.equal(exportWorkbook.worksheets[0].getCell("A1").value, "Postulantes TRM -  Primer Semestre 2027");
  assert.equal(exportWorkbook.worksheets[0].getRow(3).cellCount, 34);
});

test("los módulos administrativos gestionan usuarios, períodos, seleccionados y publicación CMS", async () => {
  const adminStore = createWorkbookStore(path.join(temporaryDirectory, "admin-modules.xlsx"));
  const password = "test-admin-password-2026";
  await adminStore.initialize({
    administrator: {
      email: "admin@example.test",
      passwordHash: await bcrypt.hash(password, 4)
    },
    defaultPeriod: { id: "26", label: "TRM I 2027" },
    defaultContent: siteContentFields.map(({ key, value }) => ({ key, value }))
  });

  const adminApp = createApp({ store: adminStore, schoolCatalog, mailer, env });
  const agent = request.agent(adminApp);

  const loginPage = await agent.get("/admin/login");
  const login = await agent
    .post("/admin/login")
    .type("form")
    .send({
      _csrf: csrfToken(loginPage.text),
      email: "admin@example.test",
      password
    });
  assert.equal(login.headers.location, "/admin");

  const usersPage = await agent.get("/admin/usuarios");
  const userResponse = await agent
    .post("/admin/usuarios")
    .type("form")
    .send({
      _csrf: csrfToken(usersPage.text),
      email: "coordinacion@example.test",
      password: "new-coordinator-password"
    });
  assert.equal(userResponse.headers.location, "/admin/usuarios?created=1");
  assert.equal((await adminStore.listUsers()).length, 2);

  const periodsPage = await agent.get("/admin/periodos");
  const periodResponse = await agent
    .post("/admin/periodos")
    .type("form")
    .send({
      _csrf: csrfToken(periodsPage.text),
      id: "27",
      label: "TRM II 2027",
      startDate: "2027-01-15",
      endDate: "2027-04-09"
    });
  assert.equal(periodResponse.headers.location, "/admin/periodos?saved=1");
  assert.deepEqual(await adminStore.findPeriodById("27"), {
    id: "27",
    label: "TRM II 2027",
    startDate: "2027-01-15",
    endDate: "2027-04-09"
  });

  const selectedRecord = Object.fromEntries(export34Headers.map((header) => [header, ""]));
  selectedRecord.RUT = "1000005-K";
  selectedRecord.Nombre = "Antes";
  const selectedBuffer = await createSelectedWorkbook([selectedRecord]);
  const selectedPage = await agent.get("/admin/seleccionados");
  await agent
    .post("/admin/seleccionados/cargar")
    .field("_csrf", csrfToken(selectedPage.text))
    .attach("archivo", selectedBuffer, {
      filename: "seleccionados.xlsx",
      contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
  const editPage = await agent.get("/admin/seleccionados/1000005-K/editar");
  assert.match(editPage.text, /href="\/admin\/seleccionados" aria-current="page"/);
  const editResponse = await agent
    .post("/admin/seleccionados/1000005-K/editar")
    .type("form")
    .send({
      _csrf: csrfToken(editPage.text),
      ...selectedRecord,
      Nombre: "Después"
    });
  assert.equal(editResponse.headers.location, "/admin/seleccionados");
  assert.equal((await adminStore.listSelected())[0].Nombre, "Después");

  const contentPage = await agent.get("/admin/edicion-sitio");
  assert.match(contentPage.text, /href="\/admin\/edicion-sitio" aria-current="page"/);
  const contentFields = {};
  for (const { key, value } of siteContentFields) contentFields[key] = value;
  contentFields["home.aboutTitle"] = "Título en borrador";
  let contentRequest = agent
    .post("/admin/edicion-sitio")
    .field("_csrf", csrfToken(contentPage.text));
  for (const [key, value] of Object.entries(contentFields)) contentRequest = contentRequest.field(key, value);
  const saveResponse = await contentRequest;
  assert.equal(saveResponse.headers.location, "/admin/edicion-sitio?saved=1");
  assert.doesNotMatch((await agent.get("/")).text, /Título en borrador/);
  assert.match((await agent.get("/admin/edicion-sitio/previsualizar")).text, /Título en borrador/);

  const publishPage = await agent.get("/admin/edicion-sitio");
  const publishResponse = await agent
    .post("/admin/edicion-sitio/publicar")
    .type("form")
    .send({ _csrf: csrfToken(publishPage.text) });
  assert.equal(publishResponse.headers.location, "/admin/edicion-sitio?published=1");
  assert.match((await agent.get("/")).text, /Título en borrador/);
});

test("el envío masivo exige revisión, permite selección y respeta los pendientes", async () => {
  const bulkStore = createWorkbookStore(path.join(temporaryDirectory, "bulk-mail.xlsx"));
  const password = "test-admin-password-2026";
  await bulkStore.initialize({
    administrator: {
      email: "bulk-admin@example.test",
      passwordHash: await bcrypt.hash(password, 4)
    },
    defaultPeriod: { id: "26", label: "TRM I 2027" }
  });
  const records = ["1000005", "1000006", "1000007"].map((body, index) => ({
    rutNormalized: calculateRutDv(body),
    email: `student${index + 1}@example.test`,
    nombre: `Estudiante ${index + 1}`,
    apepat: "Prueba",
    apemat: "",
    email_profesor: `teacher${index + 1}@example.test`,
    nombre_profesor: `Profesor ${index + 1}`,
    period: "26",
    recommendation: null,
    studentMailSentAt: "",
    teacherMailSentAt: "",
    recommendationTokenHash: ""
  }));
  await bulkStore.importApplications(records, "26");
  const bulkApp = createApp({ store: bulkStore, schoolCatalog, mailer, env });
  const bulkAgent = request.agent(bulkApp);
  const loginPage = await bulkAgent.get("/admin/login");
  await bulkAgent
    .post("/admin/login")
    .type("form")
    .send({
      _csrf: csrfToken(loginPage.text),
      email: "bulk-admin@example.test",
      password
    });

  const applicantsPage = await bulkAgent.get("/admin");
  assert.match(applicantsPage.text, /Preparar envío a todos los pendientes/);
  assert.match(applicantsPage.text, /Preparar envío a los marcados/);
  assert.match(applicantsPage.text, /name="targetIds"/);
  const firstApplication = (await bulkStore.listApplications())[0];
  const studentCallsBefore = mailState.bulkStudents.length;
  const teacherCallsBefore = mailState.bulkTeachers.length;
  const selectedPreview = await bulkAgent
    .post("/admin/correos/preparar")
    .type("form")
    .send({
      _csrf: csrfToken(applicantsPage.text),
      source: "applications",
      period: "26",
      audience: "students",
      selectionMode: "selected",
      targetIds: firstApplication.id
    });
  assert.equal(selectedPreview.status, 200);
  assert.match(selectedPreview.text, /Estudiante 1/);
  assert.doesNotMatch(selectedPreview.text, /teacher1@example\.test/);
  assert.equal(mailState.bulkStudents.length, studentCallsBefore);
  assert.equal(mailState.bulkTeachers.length, teacherCallsBefore);

  const selectedSend = await bulkAgent
    .post("/admin/correos/enviar")
    .type("form")
    .send({
      _csrf: csrfToken(selectedPreview.text),
      planId: bulkPlanId(selectedPreview.text)
    });
  assert.equal(selectedSend.status, 200);
  assert.equal(mailState.bulkStudents.length, studentCallsBefore + 1);
  assert.equal(mailState.bulkStudents.at(-1).application.email, "student1@example.test");
  assert.equal(mailState.bulkTeachers.length, teacherCallsBefore);
  assert.ok((await bulkStore.findApplicationById(firstApplication.id)).studentMailSentAt);
  const duplicateSend = await bulkAgent
    .post("/admin/correos/enviar")
    .type("form")
    .send({
      _csrf: csrfToken(selectedSend.text),
      planId: bulkPlanId(selectedPreview.text)
    });
  assert.equal(duplicateSend.status, 410);
  assert.equal(mailState.bulkStudents.length, studentCallsBefore + 1);

  const refreshPage = await bulkAgent.get("/admin?period=26");
  const allPreview = await bulkAgent
    .post("/admin/correos/preparar")
    .type("form")
    .send({
      _csrf: csrfToken(refreshPage.text),
      source: "applications",
      period: "26",
      audience: "both",
      selectionMode: "all"
    });
  assert.equal((allPreview.text.match(/<tr>/g) || []).length, 6);
  const allSend = await bulkAgent
    .post("/admin/correos/enviar")
    .type("form")
    .send({
      _csrf: csrfToken(allPreview.text),
      planId: bulkPlanId(allPreview.text)
    });
  assert.equal(allSend.status, 200);
  assert.equal(mailState.bulkStudents.length, studentCallsBefore + 3);
  assert.equal(mailState.bulkTeachers.length, teacherCallsBefore + 3);
  assert.ok((await bulkStore.listApplications()).every((record) => record.studentMailSentAt && record.teacherMailSentAt));

  await bulkStore.updateApplication(firstApplication.id, {
    teacherMailSentAt: "",
    teacherMailError: "Error temporal de prueba"
  });
  const retryPage = await bulkAgent.get("/admin?period=26");
  assert.match(retryPage.text, /Reenviar pendientes/);
  const retryCallsBefore = mailState.calls;
  const retry = await bulkAgent
    .post(`/admin/postulaciones/${encodeURIComponent(firstApplication.id)}/reenviar`)
    .type("form")
    .send({ _csrf: csrfToken(retryPage.text) });
  assert.equal(retry.headers.location, "/admin?notice=resent");
  assert.equal(mailState.calls, retryCallsBefore + 1);
  assert.equal(mailState.latest.sendStudent, false);
  assert.equal(mailState.latest.sendRecommendation, true);
  assert.ok((await bulkStore.findApplicationById(firstApplication.id)).studentMailSentAt);
  assert.ok((await bulkStore.findApplicationById(firstApplication.id)).teacherMailSentAt);

  const largeRecords = Array.from({ length: 200 }, (_, index) => {
    const body = String(3000000 + index);
    return {
      rutNormalized: calculateRutDv(body),
      email: `large-student-${index + 1}@example.test`,
      nombre: `Estudiante masivo ${index + 1}`,
      apepat: "Prueba",
      apemat: "",
      email_profesor: `large-teacher-${index + 1}@example.test`,
      nombre_profesor: `Profesor masivo ${index + 1}`,
      period: "26",
      recommendation: null,
      studentMailSentAt: "",
      teacherMailSentAt: "",
      recommendationTokenHash: ""
    };
  });
  await bulkStore.importApplications(largeRecords, "26");
  const largeApplications = (await bulkStore.listApplications())
    .filter((record) => record.email.startsWith("large-student-"));
  const largeApplicantsPage = await bulkAgent.get("/admin?period=26");
  const largePreview = await bulkAgent
    .post("/admin/correos/preparar")
    .type("form")
    .send({
      _csrf: csrfToken(largeApplicantsPage.text),
      source: "applications",
      period: "26",
      audience: "students",
      selectionMode: "selected",
      targetIds: largeApplications.map((record) => record.id)
    });
  assert.equal(largePreview.status, 200);
  assert.match(largePreview.text, /Correos de agradecimiento a estudiantes: <strong>200/);
  assert.doesNotMatch(largePreview.text, /quedan fuera del límite/);
  const largeSendCallsBefore = mailState.bulkStudents.length;
  const largeSend = await bulkAgent
    .post("/admin/correos/enviar")
    .type("form")
    .send({
      _csrf: csrfToken(largePreview.text),
      planId: bulkPlanId(largePreview.text)
    });
  assert.equal(largeSend.status, 200);
  assert.match(largeSend.text, /Correos de estudiantes enviados: <strong>200/);
  assert.equal(mailState.bulkStudents.length, largeSendCallsBefore + 200);

  const selectedPage = await bulkAgent.get("/admin/seleccionados");
  assert.doesNotMatch(selectedPage.text, /Envío masivo de correos/);
  assert.doesNotMatch(selectedPage.text, /name="targetIds"/);
  const selectedSourceAttempt = await bulkAgent
    .post("/admin/correos/preparar")
    .type("form")
    .send({
      _csrf: csrfToken(selectedPage.text),
      source: "selected",
      audience: "both",
      selectionMode: "all"
    });
  assert.equal(selectedSourceAttempt.status, 422);
  assert.match(selectedSourceAttempt.text, /desde Seleccionados aún no está habilitado/);
  assert.equal(mailState.bulkTeachers.length, teacherCallsBefore + 3);
});
