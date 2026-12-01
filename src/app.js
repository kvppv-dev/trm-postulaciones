import bcrypt from "bcryptjs";
import express from "express";
import { rateLimit } from "express-rate-limit";
import helmet from "helmet";
import session from "express-session";
import multer from "multer";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  calculateRutDv,
  validateApplication,
  validateRecommendation
} from "./domain/validation.js";
import {
  createApplicationsWorkbook,
  createSelectedWorkbook,
  export34Headers,
  importApplicationWorkbook,
  importSelectedWorkbook
} from "./services/exporters.js";
import { verifyCaptcha } from "./services/captcha.js";
import { recommendationQuestions } from "./services/recommendation-questions.js";
import { hashToken } from "./services/workbook-store.js";
import { contentMap, publicContent, siteContentFields } from "./services/site-content.js";
import { demoAccess } from "./services/demo-access.js";
import { studentRequiresConfirmation } from "./services/mailer.js";

const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
const months = [
  "enero",
  "febrero",
  "marzo",
  "abril",
  "mayo",
  "junio",
  "julio",
  "agosto",
  "septiembre",
  "octubre",
  "noviembre",
  "diciembre"
];
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 }
});
const cmsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 4 * 1024 * 1024, files: 20 }
}).any();
const MAX_BULK_EMAILS_PER_SEND = 400;

function formStrings(body) {
  return Object.fromEntries(
    Object.entries(body).map(([key, value]) => [key, typeof value === "string" ? value : ""])
  );
}

function csrfMatches(expected, submitted) {
  if (typeof submitted !== "string" || typeof expected !== "string") return false;
  const expectedBuffer = Buffer.from(expected);
  const submittedBuffer = Buffer.from(submitted);
  return (
    expectedBuffer.length === submittedBuffer.length &&
    timingSafeEqual(expectedBuffer, submittedBuffer)
  );
}

function requireCsrf(request, response, next) {
  if (!csrfMatches(request.session.csrfToken, request.body?._csrf)) {
    return response.status(403).render("message", {
      title: "Solicitud no válida",
      message: "La sesión del formulario venció. Recarga la página e inténtalo nuevamente.",
      status: 403,
      success: false
    });
  }
  return next();
}

function isSafeContentUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}

function requireAdmin(request, response, next) {
  if (!request.session.isAdmin) return response.redirect("/admin/login");
  return next();
}

function validEmail(value) {
  return typeof value === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function bulkAudience(value) {
  if (!["both", "students", "teachers"].includes(value)) {
    throw new Error("Selecciona estudiantes, profesores o ambos grupos.");
  }
  return {
    students: value === "both" || value === "students",
    teachers: value === "both" || value === "teachers"
  };
}

function selectedRecordEmail(record, field) {
  return String(record?.[field] || "").trim().toLowerCase();
}

function matchSelectedApplication(record, applications) {
  const rut = String(record.RUT || "").replace(/[.\s]/g, "").toUpperCase();
  const teacherEmail = selectedRecordEmail(record, "Email Profesor");
  const matches = applications.filter((application) =>
    application.rutNormalized === rut &&
    (!teacherEmail || application.email_profesor === teacherEmail)
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function buildBulkMailPlan({
  selectionMode,
  audienceValue,
  periodId,
  selectedIds,
  applications
}) {
  if (!["all", "selected"].includes(selectionMode)) {
    throw new Error("Selecciona todos los pendientes o los registros marcados.");
  }
  const audience = bulkAudience(audienceValue);
  const selectedSet = new Set(selectedIds);
  const candidates = [];
  const selectedLimit = 200;
  if (selectionMode === "selected" && (selectedSet.size === 0 || selectedSet.size > selectedLimit)) {
    throw new Error(`Marca entre 1 y ${selectedLimit} registros para un envío selectivo.`);
  }

  const records = applications.filter((application) =>
    application.period === periodId &&
    (selectionMode === "all" || selectedSet.has(application.id))
  );
  for (const application of records) {
    const teacherPending = !application.recommendation?.submittedAt;
    const studentPending = !application.studentMailSentAt;
    const student = audience.students && studentPending && validEmail(application.email);
    const teacher = audience.teachers &&
      teacherPending &&
      validEmail(application.email_profesor) &&
      (selectionMode === "selected" || !application.teacherMailSentAt);
    if (student || teacher) {
      candidates.push({
        applicationId: application.id,
        student,
        teacher,
        studentRecipient: student ? { name: application.nombre, email: application.email } : null,
        teacherRecipient: teacher
          ? { name: application.nombre_profesor, email: application.email_profesor }
          : null
      });
    }
  }

  let remaining = MAX_BULK_EMAILS_PER_SEND;
  let omittedByLimit = 0;
  const targets = [];
  for (const candidate of candidates) {
    const target = { ...candidate };
    for (const kind of ["student", "teacher"]) {
      if (!target[kind]) continue;
      if (remaining > 0) remaining -= 1;
      else {
        target[kind] = false;
        omittedByLimit += 1;
      }
    }
    if (target.student || target.teacher) targets.push(target);
  }

  return {
    source: "applications",
    selectionMode,
    periodId,
    audienceValue,
    targets,
    mailLimit: MAX_BULK_EMAILS_PER_SEND,
    studentCount: targets.filter((target) => target.student).length,
    teacherCount: targets.filter((target) => target.teacher).length,
    omittedByLimit,
    createdAt: Date.now()
  };
}

function santiagoDate(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Santiago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(value);
  const fields = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

function isPeriodOpen(period, today = santiagoDate()) {
  if (!period) return false;
  return (!period.startDate || today >= period.startDate) && (!period.endDate || today <= period.endDate);
}

function renderApplication(
  response,
  {
    values = {},
    errors = {},
    status = 200,
    siteKey = "",
    periods = response.locals.periods || [],
    periodId = response.locals.periodId || "",
    periodClosed = false
  } = {}
) {
  return response.status(status).render("postular", {
    months,
    values,
    errors,
    csrfToken: response.locals.csrfToken,
    siteKey,
    periods,
    openPeriodIds: periods.filter((period) => isPeriodOpen(period)).map((period) => period.id),
    periodId,
    periodClosed,
    closedMessage: publicContent(response.locals.siteContent, "application.closedMessage")
  });
}

function renderRecommendation(response, application, { values = {}, errors = {}, status = 200 } = {}) {
  return response.status(status).render("recomendacion", {
    application,
    errors,
    questions: recommendationQuestions.map((_question, index) =>
      publicContent(response.locals.siteContent, `recommendation.question.${index + 1}`)
    ),
    values,
    csrfToken: response.locals.csrfToken
  });
}

function resultPage(response, success, title, message, status = 200) {
  if (title === "Recomendación recibida") {
    title = publicContent(response.locals.siteContent, "recommendation.successTitle");
    message = publicContent(response.locals.siteContent, "recommendation.successMessage");
  }
  return response.status(status).render("message", { success, title, message, status });
}

function publicUrl(env, pathname) {
  return new URL(pathname, env.PUBLIC_BASE_URL || "http://localhost:3000").toString();
}

async function attemptApplicationEmails(
  mailer,
  store,
  application,
  tokens,
  env,
  sendRecommendation = true,
  sendStudent = true
) {
  const content = contentMap(await store.listContent());
  const results = await mailer.sendApplicationEmails({
    application,
    studentConfirmationUrl: tokens.student
      ? publicUrl(env, `/registro/confirmar/estudiante/${tokens.student}`)
      : "",
    recommendationUrl: tokens.recommendation
      ? publicUrl(env, `/recomendacion/${tokens.recommendation}`)
      : "",
    sendStudent,
    sendRecommendation,
    templates: {
      studentSubject: publicContent(content, "email.student.subject"),
      studentBody: publicContent(content, "email.student.body"),
      studentAcknowledgmentBody: publicContent(content, "email.student.acknowledgmentBody"),
      teacherSubject: publicContent(content, "email.teacher.subject"),
      teacherBody: publicContent(content, "email.teacher.body")
    }
  });
  const sentAt = new Date().toISOString();
  await store.updateApplication(application.id, {
    studentMailSentAt: sendStudent
      ? results.studentSent
        ? sentAt
        : ""
      : application.studentMailSentAt,
    studentMailError: sendStudent ? results.studentError : application.studentMailError || "",
    teacherMailSentAt: sendRecommendation
      ? results.teacherSent
        ? sentAt
        : ""
      : application.teacherMailSentAt,
    teacherMailError: sendRecommendation ? results.teacherError : application.teacherMailError || ""
  });
  return results;
}

export function createApp({ store, schoolCatalog, mailer, env = process.env }) {
  const confirmationRequired = studentRequiresConfirmation(env);
  let mailSendInProgress = false;
  if (!store || !schoolCatalog || !mailer) {
    throw new Error("La aplicación requiere el almacén Excel, el catálogo de colegios y el servicio de correo.");
  }

  const app = express();
  if (
    env.DEMO_MODE === "true" &&
    Boolean(env.RECAPTCHA_SITE_KEY) !== Boolean(env.RECAPTCHA_SECRET_KEY)
  ) {
    throw new Error("Configura ambas claves de reCAPTCHA para activar la validación en la demo.");
  }
  app.set("view engine", "ejs");
  app.set("views", path.join(currentDirectory, "views"));
  if (env.TRUST_PROXY === "true") app.set("trust proxy", 1);
  const plainHttp = /^http:\/\//i.test(env.PUBLIC_BASE_URL || "");
  const securityHeaders = (secure) =>
    helmet({
      strictTransportSecurity: secure,
      contentSecurityPolicy: {
        directives: {
          upgradeInsecureRequests: secure ? [] : null,
          defaultSrc: ["'self'"],
          baseUri: ["'self'"],
          connectSrc: ["'self'", "https://www.google.com", "https://www.gstatic.com"],
          fontSrc: [
            "'self'",
            "data:",
            "https://cdnjs.cloudflare.com",
            "https://fonts.gstatic.com",
            "https://kit-digital-uc-prod.s3.amazonaws.com"
          ],
          formAction: ["'self'"],
          frameAncestors: ["'self'"],
          frameSrc: ["'self'", "https://www.google.com", "https://recaptcha.google.com"],
          imgSrc: [
            "'self'",
            "data:",
            "https://kit-digital-uc-desa.s3.amazonaws.com",
            "https://kit-digital-uc-prod.s3.amazonaws.com",
            "https://web-uc-prod.s3.amazonaws.com"
          ],
          objectSrc: ["'none'"],
          scriptSrc: [
            "'self'",
            "https://kit-digital-uc-prod.s3.amazonaws.com",
            "https://cdn.jsdelivr.net",
            "https://www.google.com",
            "https://www.gstatic.com"
          ],
          styleSrc: [
            "'self'",
            "'unsafe-inline'",
            "https://fonts.googleapis.com",
            "https://kit-digital-uc-prod.s3.amazonaws.com",
            "https://cdn.jsdelivr.net",
            "https://cdnjs.cloudflare.com"
          ]
        }
      }
    });
  const httpsHeaders = securityHeaders(true);
  const httpHeaders = securityHeaders(false);
  // Forzar HTTPS solo si la solicitud ya llegó por HTTPS; por HTTP rompería imágenes y enlaces.
  app.use((request, response, next) =>
    (request.secure ? httpsHeaders : httpHeaders)(request, response, next)
  );
  app.use((request, response, next) => {
    response.locals.demoMode = env.DEMO_MODE === "true";
    response.locals.demoMailConfigured = mailer.isConfigured;
    response.locals.adminPath = request.path;
    response.locals.captchaConfigured = Boolean(env.RECAPTCHA_SITE_KEY && env.RECAPTCHA_SECRET_KEY);
    next();
  });
  if (env.DEMO_MODE === "true") {
    app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 500 }));
    app.use(demoAccess(env));
  }
  app.use(express.static(path.join(currentDirectory, "..", "public")));
  app.use(express.urlencoded({ extended: false, limit: "64kb" }));
  app.use(
    session({
      name: "trm.sid",
      secret: env.SESSION_SECRET || randomBytes(32).toString("hex"),
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        maxAge: 8 * 60 * 60 * 1000,
        sameSite: "strict",
        secure: env.NODE_ENV === "production" && !plainHttp
      }
    })
  );
  app.use((request, response, next) => {
    request.session.csrfToken ||= randomBytes(32).toString("hex");
    response.locals.csrfToken = request.session.csrfToken;
    next();
  });
  app.use((request, response, next) => {
    store
      .listContent()
      .then((items) => {
        response.locals.siteContent = contentMap(items);
        response.locals.siteText = (key) => publicContent(response.locals.siteContent, key);
        next();
      })
      .catch(next);
  });
  const registrationLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });
  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });
  const bulkMailPrepareLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 20,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });
  const bulkMailSendLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 5,
    standardHeaders: "draft-8",
    legacyHeaders: false
  });

  async function getPeriods() {
    const periods = await store.listPeriods();
    if (periods.length) return periods;
    return [
      {
        id: env.TRM_PERIOD_ID || "26",
        label: env.TRM_PERIOD_LABEL || "TRM I 2027",
        startDate: "",
        endDate: ""
      }
    ];
  }

  app.get("/healthz", (_request, response) => response.json({ status: "ok" }));
  app.get("/", (_request, response) => response.render("home"));
  app.get("/galeria/", (_request, response) =>
    response.render("galeria", {
      photos: [
        ...Array.from({ length: 5 }, (_, index) => ({ year: "2023", number: index + 1 })),
        ...Array.from({ length: 9 }, (_, index) => ({ year: "2022", number: index + 1 }))
      ].map((photo) => ({
        ...photo,
        src: publicContent(
          response.locals.siteContent,
          `gallery.image.${photo.year}.${photo.number}`
        )
      }))
    })
  );
  app.get("/login", (_request, response) => response.render("login-unavailable"));
  app.get("/contactenos", (_request, response) =>
    response.render("contacto", {
      values: {},
      errors: {},
      siteKey: env.RECAPTCHA_SITE_KEY || "",
      csrfToken: response.locals.csrfToken
    })
  );
  app.post("/contactenos", registrationLimiter, requireCsrf, async (request, response, next) => {
    const values = formStrings(request.body);
    const errors = {};
    for (const field of ["name", "lastname"]) {
      if (!values[field].trim() || values[field].length > 100) {
        errors[field] = "Ingresa un nombre de hasta 100 caracteres.";
      }
    }
    if (
      values.email.length > 50 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email)
    ) {
      errors.email = "Ingresa un correo válido de hasta 50 caracteres.";
    }
    if (values.phone.length > 40) errors.phone = "Máximo 40 caracteres.";
    if (!values.message.trim() || values.message.length > 2000) {
      errors.message = "Ingresa una consulta de hasta 2.000 caracteres.";
    }
    if (Object.keys(errors).length) {
      return response.status(422).render("contacto", {
        values,
        errors,
        siteKey: env.RECAPTCHA_SITE_KEY || "",
        csrfToken: response.locals.csrfToken
      });
    }

    try {
      let captchaValid;
      try {
        captchaValid = await verifyCaptcha(
          values["g-recaptcha-response"],
          request.ip,
          env
        );
      } catch (error) {
        console.error("No se pudo verificar reCAPTCHA del contacto:", error.message);
        return response.status(503).render("contacto", {
          values,
          errors: { captcha: "No fue posible verificar reCAPTCHA; tu consulta no se envió." },
          siteKey: env.RECAPTCHA_SITE_KEY || "",
          csrfToken: response.locals.csrfToken
        });
      }
      if (!captchaValid) {
        return response.status(422).render("contacto", {
          values,
          errors: { captcha: "Completa la verificación reCAPTCHA." },
          siteKey: env.RECAPTCHA_SITE_KEY || "",
          csrfToken: response.locals.csrfToken
        });
      }

      try {
        await mailer.sendContactEmail({
          name: values.name.trim(),
          lastname: values.lastname.trim(),
          email: values.email.trim().toLowerCase(),
          phone: values.phone.trim(),
          message: values.message.trim(),
          recipient: publicContent(response.locals.siteContent, "site.email")
        });
      } catch (error) {
        console.error("No se pudo enviar la consulta de contacto:", error.message);
        return response.status(503).render("contacto", {
          values,
          errors: { form: "No fue posible enviar tu consulta. Inténtalo más tarde." },
          siteKey: env.RECAPTCHA_SITE_KEY || "",
          csrfToken: response.locals.csrfToken
        });
      }
      return resultPage(
        response,
        true,
        "Consulta enviada",
        "Gracias por contactarnos. Recibimos tu consulta."
      );
    } catch (error) {
      return next(error);
    }
  });
  app.get("/api/colegios", (request, response) => {
    response.json(schoolCatalog.search(request.query.q, { minimumLength: 3 }));
  });

  app.get("/postular", async (_request, response, next) => {
    try {
      const periods = await getPeriods();
      const activePeriod =
        periods.find((period) => period.id === (env.TRM_PERIOD_ID || "")) ||
        periods.find((period) => isPeriodOpen(period)) ||
        periods[0];
      response.locals.periods = periods;
      response.locals.periodId = activePeriod?.id || "";
      return renderApplication(response, {
        siteKey: env.RECAPTCHA_SITE_KEY || "",
        periods,
        periodId: activePeriod?.id || "",
        periodClosed: !isPeriodOpen(activePeriod)
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/postular", registrationLimiter, requireCsrf, async (request, response, next) => {
    const body = formStrings(request.body);
    try {
      const periods = await getPeriods();
      response.locals.periods = periods;
      response.locals.periodId =
        periods.find((item) => item.id === (env.TRM_PERIOD_ID || ""))?.id ||
        periods.find((item) => isPeriodOpen(item))?.id ||
        periods[0]?.id ||
        "";
      const period = periods.find((item) => item.id === body.periodo);
      if (!isPeriodOpen(period)) {
        return renderApplication(response, {
          values: body,
          errors: {
            periodo: period
              ? publicContent(response.locals.siteContent, "application.closedMessage")
              : "Selecciona un período válido."
          },
          status: 422,
          siteKey: env.RECAPTCHA_SITE_KEY || "",
          periods,
          periodId: response.locals.periodId,
          periodClosed: Boolean(period)
        });
      }
    } catch (error) {
      return next(error);
    }
    const validation = validateApplication(body, schoolCatalog, body.periodo);
    if (!validation.isValid) {
      return renderApplication(response, {
        values: body,
        errors: validation.errors,
        status: 422,
        siteKey: env.RECAPTCHA_SITE_KEY || ""
      });
    }

    try {
      let captchaValid;
      try {
        captchaValid = await verifyCaptcha(body["g-recaptcha-response"], request.ip, env);
      } catch (error) {
        console.error("No se pudo verificar reCAPTCHA:", error.message);
        return renderApplication(response, {
          values: body,
          errors: {
            captcha: "No fue posible verificar reCAPTCHA; tu postulación no se guardó."
          },
          status: 503,
          siteKey: env.RECAPTCHA_SITE_KEY || ""
        });
      }
      if (!captchaValid) {
        return renderApplication(response, {
          values: body,
          errors: { captcha: "Completa la verificación reCAPTCHA." },
          status: 422,
          siteKey: env.RECAPTCHA_SITE_KEY || ""
        });
      }

      const studentToken = confirmationRequired ? randomBytes(32).toString("hex") : "";
      const sendRecommendation = !confirmationRequired || env.SEND_RECOMMENDATION_ON_REGISTRATION !== "false";
      const recommendationToken = sendRecommendation ? randomBytes(32).toString("hex") : "";
      const application = {
        period: body.periodo,
        rut: body.rut.trim(),
        rutNormalized: validation.normalizedRut,
        birthDate: validation.birthDate,
        gender: body.genero,
        nombre: body.nombre.trim(),
        apepat: body.apepat.trim(),
        apemat: body.apemat.trim(),
        email: body.email.trim().toLowerCase(),
        passwordHash: await bcrypt.hash(body.contrasena, 12),
        schoolId: validation.school.id,
        schoolName: validation.school.name,
        schoolComuna: validation.school.comuna,
        schoolRbd: validation.school.rbd,
        schoolRegion: validation.school.region,
        curso: body.curso,
        promedio: Number(body.promedio),
        carta: body.carta.trim(),
        nombre_profesor: body.nombre_profesor.trim(),
        email_profesor: body.email_profesor.trim().toLowerCase(),
        createdAt: new Date().toISOString(),
        studentConfirmedAt: "",
        studentTokenHash: studentToken ? hashToken(studentToken) : "",
        recommendationTokenHash: recommendationToken ? hashToken(recommendationToken) : "",
        recommendation: null,
        studentMailSentAt: "",
        teacherMailSentAt: "",
        studentMailError: "",
        teacherMailError: ""
      };
      const result = await store.createApplication(application);
      if (result.duplicate) {
        return renderApplication(response, {
          values: body,
          errors: {
            rut: `Ya existe una postulación registrada para este RUT y período (${result.record.id}).`
          },
          status: 409,
          siteKey: env.RECAPTCHA_SITE_KEY || ""
        });
      }

      const emailResults = await attemptApplicationEmails(
        mailer,
        store,
        result.record,
        { student: studentToken, recommendation: recommendationToken },
        env,
        sendRecommendation
      );
      const missingMessages = [];
      if (!emailResults.studentSent) missingMessages.push("el correo al postulante");
      if (!emailResults.teacherSent && !emailResults.teacherDeferred) {
        missingMessages.push("la solicitud de recomendación al profesor");
      }
      request.session.receipt = {
        applicationId: result.record.id,
        allEmailsSent: missingMessages.length === 0,
        recommendationDeferred: emailResults.teacherDeferred,
        confirmationRequired,
        missingMessages
      };
      return response.redirect(303, "/postular/recibida");
    } catch (error) {
      return next(error);
    }
  });

  app.get("/postular/recibida", (request, response) => {
    const receipt = request.session.receipt;
    if (!receipt) return response.redirect("/postular");
    delete request.session.receipt;
    return response.render("receipt", { receipt });
  });

  app.get("/registro/confirmar/estudiante/:token", async (request, response, next) => {
    try {
      const recommendationToken =
        env.SEND_RECOMMENDATION_ON_REGISTRATION === "false"
          ? randomBytes(32).toString("hex")
          : "";
      const confirmation = await store.confirmStudent(
        hashToken(request.params.token),
        new Date().toISOString(),
        recommendationToken ? hashToken(recommendationToken) : "",
        env.SEND_RECOMMENDATION_ON_REGISTRATION === "false"
      );
      if (!confirmation) {
        return resultPage(
          response,
          false,
          "Enlace no válido",
          "El enlace de confirmación no existe o ya fue utilizado.",
          404
        );
      }
      if (confirmation.recommendationDeferred) {
        let teacherMailSentAt = "";
        let teacherMailError = "";
        try {
          await mailer.sendRecommendationEmail({
            application: confirmation.record,
            recommendationUrl: publicUrl(env, `/recomendacion/${recommendationToken}`),
            templates: (() => {
              const content = response.locals.siteContent;
              return {
                teacherSubject: publicContent(content, "email.teacher.subject"),
                teacherBody: publicContent(content, "email.teacher.body")
              };
            })()
          });
          teacherMailSentAt = new Date().toISOString();
        } catch (error) {
          console.error("No se pudo enviar la solicitud de recomendación:", error.message);
          teacherMailError = error.message;
        }
        await store.updateApplication(confirmation.record.id, {
          teacherMailSentAt,
          teacherMailError
        });
        const message = teacherMailSentAt
          ? "Tu cuenta TRM quedó confirmada y enviamos la solicitud de recomendación al profesor."
          : "Tu cuenta quedó confirmada, pero no se pudo enviar la solicitud de recomendación. Contacta a la coordinación.";
        return resultPage(response, true, "Cuenta confirmada", message);
      }
      return resultPage(response, true, "Cuenta confirmada", "Tu cuenta TRM quedó confirmada.");
    } catch (error) {
      return next(error);
    }
  });

  app.get("/recomendacion/:token", async (request, response, next) => {
    try {
      const application = await store.findByTokenHash(
        "recommendationTokenHash",
        hashToken(request.params.token)
      );
      if (!application || application.recommendation?.submittedAt) {
        return resultPage(
          response,
          false,
          "Enlace no disponible",
          "El enlace de recomendación no es válido o la carta ya fue enviada.",
          404
        );
      }
      return renderRecommendation(response, application);
    } catch (error) {
      return next(error);
    }
  });

  app.post(
    "/recomendacion/:token",
    registrationLimiter,
    requireCsrf,
    async (request, response, next) => {
      try {
        const application = await store.findByTokenHash(
          "recommendationTokenHash",
          hashToken(request.params.token)
        );
        if (!application || application.recommendation?.submittedAt) {
          return resultPage(
            response,
            false,
            "Enlace no disponible",
            "El enlace de recomendación no es válido o la carta ya fue enviada.",
            404
          );
        }

        const body = formStrings(request.body);
        const validation = validateRecommendation(body, schoolCatalog);
        if (!validation.isValid) {
          return renderRecommendation(response, application, {
            values: body,
            errors: validation.errors,
            status: 422
          });
        }

        const submitted = await store.submitRecommendation(hashToken(request.params.token), {
          schoolId: validation.school.id,
          schoolName: validation.school.name,
          schoolComuna: validation.school.comuna,
          dependency: validation.dependency,
          teacherAverage: validation.teacherAverage,
          answers: validation.answers,
          submittedAt: new Date().toISOString()
        });
        if (!submitted) {
          return resultPage(
            response,
            false,
            "Enlace no disponible",
            "El enlace de recomendación no es válido o la carta ya fue enviada.",
            404
          );
        }
        return resultPage(
          response,
          true,
          "Recomendación recibida",
          "¡Agradecemos su tiempo y colaboración! Hemos recibido su carta de recomendación con éxito."
        );
      } catch (error) {
        return next(error);
      }
    }
  );

  app.get("/admin/login", async (_request, response, next) => {
    try {
      return response.render("admin-login", {
        error: "",
        configured: Boolean(
          (await store.listUsers()).length || (env.ADMIN_EMAIL && env.ADMIN_PASSWORD_HASH)
        )
      });
    } catch (error) {
      return next(error);
    }
  });
  app.post("/admin/login", loginLimiter, requireCsrf, async (request, response, next) => {
    try {
      const email = String(request.body.email || "").trim().toLowerCase();
      const password = String(request.body.password || "");
      const user = await store.findUserByEmail(email);
      const fallbackAdmin =
        email === String(env.ADMIN_EMAIL || "").toLowerCase() ? env.ADMIN_PASSWORD_HASH : "";
      const passwordHash = user?.passwordHash || fallbackAdmin;
      if (!passwordHash) {
        return response.status(503).render("admin-login", {
          error: "No hay usuarios administrativos configurados.",
          configured: false
        });
      }
      const passwordMatches = await bcrypt.compare(password, passwordHash);
      if (!passwordMatches) {
        return response.status(401).render("admin-login", {
          error: "Correo o contraseña incorrectos.",
          configured: true
        });
      }
      request.session.regenerate((error) => {
        if (error) return next(error);
        request.session.isAdmin = true;
        request.session.adminEmail = user?.email || email;
        request.session.csrfToken = randomBytes(32).toString("hex");
        return response.redirect("/admin");
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/usuarios", requireAdmin, async (request, response, next) => {
    try {
      return response.render("admin-users", {
        users: await store.listUsers(),
        adminEmail: request.session.adminEmail,
        error: String(request.query.error || ""),
        notice: request.query.created ? "Usuario creado." : "",
        csrfToken: response.locals.csrfToken
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/admin/usuarios", requireAdmin, requireCsrf, async (request, response, next) => {
    try {
      const email = String(request.body.email || "").trim().toLowerCase();
      const password = String(request.body.password || "");
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return response.redirect("/admin/usuarios?error=Ingresa+un+correo+válido.");
      }
      if (password.length < 12 || password.length > 128) {
        return response.redirect("/admin/usuarios?error=La+contraseña+debe+tener+entre+12+y+128+caracteres.");
      }
      const result = await store.createUser({
        email,
        passwordHash: await bcrypt.hash(password, 12)
      });
      if (result.duplicate) {
        return response.redirect("/admin/usuarios?error=Ya+existe+un+usuario+con+ese+correo.");
      }
      return response.redirect("/admin/usuarios?created=1");
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/periodos", requireAdmin, async (request, response, next) => {
    try {
      return response.render("admin-periods", {
        periods: await getPeriods(),
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken,
        error: "",
        notice: request.query.saved ? "Período guardado." : ""
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/admin/periodos", requireAdmin, requireCsrf, async (request, response, next) => {
    try {
      const period = {
        id: String(request.body.id || "").trim(),
        label: String(request.body.label || "").trim(),
        startDate: String(request.body.startDate || "").trim(),
        endDate: String(request.body.endDate || "").trim()
      };
      const validDate = (value) =>
        !value ||
        (/^\d{4}-\d{2}-\d{2}$/.test(value) &&
          !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
          new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value);
      if (
        !/^[a-zA-Z0-9_-]{1,20}$/.test(period.id) ||
        !period.label ||
        period.label.length > 80 ||
        !validDate(period.startDate) ||
        !validDate(period.endDate) ||
        (period.startDate && period.endDate && period.startDate > period.endDate)
      ) {
        return response.status(422).render("admin-periods", {
          periods: await getPeriods(),
          adminEmail: request.session.adminEmail,
          csrfToken: response.locals.csrfToken,
          error: "Revisa identificador, nombre y fechas del período.",
          notice: ""
        });
      }
      await store.savePeriod(period);
      return response.redirect("/admin/periodos?saved=1");
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/seleccionados", requireAdmin, async (request, response, next) => {
    try {
      const [records, applications] = await Promise.all([
        store.listSelected(),
        store.listApplications()
      ]);
      return response.render("admin-selected", {
        records: records.map((record) => {
          const application = matchSelectedApplication(record, applications);
          return {
            ...record,
            studentMailStatus:
              record.studentMailSentAt || application?.studentMailSentAt ? "Enviado" : "Pendiente",
            recommendationStatus: application
              ? application.recommendation?.submittedAt
                ? "Recibida"
                : "Pendiente"
              : "Sin postulación asociada",
            teacherMailStatus: application
              ? application.teacherMailSentAt
                ? "Enviado"
                : "Pendiente"
              : validEmail(selectedRecordEmail(record, "Email Profesor"))
                ? "Omitido"
                : "—",
            studentMailPending: !record.studentMailSentAt && !application?.studentMailSentAt,
            teacherMailPending: Boolean(
              application &&
              !application.recommendation?.submittedAt &&
              !application.teacherMailSentAt
            ),
            teacherApplicationMissing:
              !application && validEmail(selectedRecordEmail(record, "Email Profesor"))
          };
        }),
        headers: export34Headers,
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken,
        notice: request.query.notice === "imported" ? "Carga masiva completada." : "",
        error: String(request.query.error || "")
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/seleccionados/:rut/editar", requireAdmin, async (request, response, next) => {
    try {
      const normalizedRut = decodeURIComponent(request.params.rut).replace(/\./g, "").toUpperCase();
      const record = (await store.listSelected()).find((item) => item.RUT === normalizedRut);
      if (!record) return response.redirect("/admin/seleccionados");
      return response.render("admin-selected-edit", {
        record,
        headers: export34Headers,
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken,
        error: ""
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post(
    "/admin/seleccionados/:rut/editar",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      try {
        const oldRut = decodeURIComponent(request.params.rut).replace(/\./g, "").toUpperCase();
        const record = Object.fromEntries(
          export34Headers.map((header) => [
            header,
            typeof request.body[header] === "string" ? request.body[header].trim() : ""
          ])
        );
        if (record.RUT !== oldRut && !/^\d{7,8}-[\dK]$/.test(record.RUT)) {
          return response.status(422).render("admin-selected-edit", {
            record,
            headers: export34Headers,
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken,
            error: "Ingresa un RUT válido."
          });
        }
        let validRut = false;
        try {
          validRut = /^\d{7,8}-[\dK]$/.test(record.RUT) &&
            calculateRutDv(record.RUT.slice(0, -2)) === record.RUT;
        } catch {
          validRut = false;
        }
        if (!validRut) {
          return response.status(422).render("admin-selected-edit", {
            record,
            headers: export34Headers,
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken,
            error: "El dígito verificador no coincide."
          });
        }
        const updated = await store.updateSelected(oldRut, record);
        if (!updated) return response.redirect("/admin/seleccionados");
        return response.redirect("/admin/seleccionados");
      } catch (error) {
        if (error.message === "Ya existe un seleccionado con ese RUT.") {
          const record = Object.fromEntries(export34Headers.map((header) => [header, request.body[header] || ""]));
          return response.status(422).render("admin-selected-edit", {
            record,
            headers: export34Headers,
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken,
            error: error.message
          });
        }
        return next(error);
      }
    }
  );

  app.get("/admin/edicion-sitio", requireAdmin, async (request, response, next) => {
    try {
      const stored = new Map((await store.listContent()).map((item) => [item.key, item]));
      const fields = siteContentFields.map((field) => ({
        ...field,
        draft: stored.get(field.key)?.draft ?? field.value,
        published: stored.get(field.key)?.published ?? field.value
      }));
      return response.render("admin-content", {
        fields,
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken,
        notice: request.query.saved
          ? "Borrador guardado."
          : request.query.published
            ? "Contenido publicado."
            : "",
        error: ""
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post("/admin/edicion-sitio", requireAdmin, cmsUpload, requireCsrf, async (request, response, next) => {
    try {
      const allowedKeys = new Set(siteContentFields.map((field) => field.key));
      const draftItems = [];
      for (const field of siteContentFields) {
        const value = request.body[field.key];
        if (typeof value !== "string" || value.length > 20000) {
          return response.status(422).send("El contenido excede el límite permitido.");
        }
        if (field.key.toLowerCase().includes("image") && (
          !value.startsWith("/") ||
          value.startsWith("//") ||
          value.includes("..") ||
          !/^\/[a-zA-Z0-9/_\-.]+$/.test(value)
        )) {
          return response.status(422).send("Las imágenes deben usar una ruta local válida del sitio.");
        }
        if (
          (field.key.endsWith("Url") || ["site.facebook", "site.instagram"].includes(field.key)) &&
          !isSafeContentUrl(value)
        ) {
          return response.status(422).send("Los enlaces administrables deben usar una URL HTTPS válida.");
        }
        draftItems.push({ key: field.key, draft: value });
      }
      for (const file of request.files || []) {
        if (!allowedKeys.has(file.fieldname) || !file.fieldname.toLowerCase().includes("image")) {
          return response.status(422).send("El archivo no corresponde a una imagen administrable.");
        }
        let extension;
        if (
          file.buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
        ) extension = ".jpg";
        else if (file.buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) extension = ".png";
        else if (
          file.buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
          file.buffer.subarray(8, 12).toString("ascii") === "WEBP"
        ) extension = ".webp";
        else return response.status(422).send("Formato de imagen no válido; usa JPG, PNG o WebP.");
        const filename = `${randomUUID()}${extension}`;
        const uploadDirectory = path.join(currentDirectory, "..", "public", "uploads");
        await mkdir(uploadDirectory, { recursive: true });
        await writeFile(path.join(uploadDirectory, filename), file.buffer, { flag: "wx" });
        const item = draftItems.find((candidate) => candidate.key === file.fieldname);
        item.draft = `/uploads/${filename}`;
      }
      const studentBody = draftItems.find((item) => item.key === "email.student.body")?.draft || "";
      const teacherBody = draftItems.find((item) => item.key === "email.teacher.body")?.draft || "";
      const acknowledgmentBody = draftItems.find((item) => item.key === "email.student.acknowledgmentBody")?.draft || "";
      if (
        !draftItems.find((item) => item.key === "email.student.subject")?.draft.trim() ||
        !studentBody.includes("{{url_confirmacion}}") ||
        !acknowledgmentBody.trim() ||
        acknowledgmentBody.includes("{{url_confirmacion}}") ||
        !draftItems.find((item) => item.key === "email.teacher.subject")?.draft.trim() ||
        !teacherBody.includes("{{url_recomendacion}}")
      ) {
        return response.status(422).render("admin-content", {
          fields: siteContentFields.map((field) => ({
            ...field,
            draft:
              draftItems.find((item) => item.key === field.key)?.draft ??
              response.locals.siteText(field.key),
            published: response.locals.siteText(field.key)
          })),
          adminEmail: request.session.adminEmail,
          csrfToken: response.locals.csrfToken,
          notice: "",
          error: "Los asuntos y cuerpos no pueden quedar vacíos. Conserva los enlaces únicos de confirmación y recomendación en sus plantillas, pero no agregues activación al agradecimiento."
        });
      }
      await store.saveContent(draftItems);
      return response.redirect("/admin/edicion-sitio?saved=1");
    } catch (error) {
      if (error instanceof multer.MulterError) return next(error);
      return next(error);
    }
  });

  app.post(
    "/admin/edicion-sitio/publicar",
    requireAdmin,
    requireCsrf,
    async (_request, response, next) => {
      try {
        await store.publishContent();
        return response.redirect("/admin/edicion-sitio?published=1");
      } catch (error) {
        return next(error);
      }
    }
  );

  app.get("/admin/edicion-sitio/previsualizar", requireAdmin, async (request, response, next) => {
    try {
      const stored = new Map((await store.listContent()).map((item) => [item.key, item]));
      const fields = siteContentFields.map((field) => ({
        ...field,
        draft: stored.get(field.key)?.draft ?? field.value
      }));
      return response.render("admin-content-preview", { fields, adminEmail: request.session.adminEmail });
    } catch (error) {
      return next(error);
    }
  }  );

  app.get("/admin/postulaciones/:id", requireAdmin, async (request, response, next) => {
    try {
      const application = await store.findApplicationById(request.params.id);
      if (!application) return response.status(404).send("Postulación no encontrada.");
      return response.render("admin-application", {
        application,
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken
      });
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/postulaciones/:id/editar", requireAdmin, async (request, response, next) => {
    try {
      const application = await store.findApplicationById(request.params.id);
      if (!application) return response.status(404).send("Postulación no encontrada.");
      return response.render("admin-application-edit", {
        application,
        adminEmail: request.session.adminEmail,
        csrfToken: response.locals.csrfToken,
        error: ""
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post(
    "/admin/postulaciones/:id/editar",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      try {
        const application = await store.findApplicationById(request.params.id);
        if (!application) return response.status(404).send("Postulación no encontrada.");
        const update = Object.fromEntries(
          ["nombre", "apepat", "apemat", "email", "nombre_profesor", "email_profesor"].map(
            (field) => [field, String(request.body[field] || "").trim()]
          )
        );
        if (
          !update.nombre ||
          !update.apepat ||
          update.nombre.length > 100 ||
          update.apepat.length > 100 ||
          update.apemat.length > 100 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(update.email) ||
          update.email.length > 50 ||
          !update.nombre_profesor ||
          update.nombre_profesor.length > 100 ||
          !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(update.email_profesor) ||
          update.email_profesor.length > 50
        ) {
          return response.status(422).render("admin-application-edit", {
            application: { ...application, ...update },
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken,
            error: "Revisa nombres y correos. Los correos deben ser válidos."
          });
        }
        update.email = update.email.toLowerCase();
        update.email_profesor = update.email_profesor.toLowerCase();
        await store.updateApplication(application.id, update);
        return response.redirect(`/admin/postulaciones/${encodeURIComponent(application.id)}`);
      } catch (error) {
        return next(error);
      }
    }
  );

  app.get("/admin", requireAdmin, async (request, response, next) => {
    try {
      const records = await store.listApplications();
      const search = String(request.query.q || "").trim().toLowerCase();
      const periods = await getPeriods();
      const selectedPeriod =
        String(request.query.period || env.TRM_PERIOD_ID || periods[0]?.id || "").trim();
      const applications = records
        .filter((record) => record.period === selectedPeriod)
        .filter((record) =>
          search
            ? [
                record.rutNormalized,
                record.nombre,
                record.apepat,
                record.apemat,
                record.email
              ]
                .join(" ")
                .toLowerCase()
                .includes(search)
            : true
        )
        .map((record) => ({
          id: record.id,
          rut: record.rutNormalized,
          email: record.email,
          nombre: record.nombre,
          apepat: record.apepat,
          apemat: record.apemat,
          curso: record.curso,
          ficha: record.id,
          estado: "Postulación Recibida",
          alumnoConfirma:
            record.legacyAlumnoConfirma || (record.studentConfirmedAt ? "Sí" : "Pendiente"),
          teacher: record.nombre_profesor,
          recommendation: record.recommendation ? "Recibida" : "Pendiente",
          recommendationPending: !record.recommendation?.submittedAt,
          studentMailPending: !record.studentMailSentAt,
          teacherMailPending:
            !record.teacherMailSentAt &&
            !record.recommendation?.submittedAt &&
            !(
              confirmationRequired &&
              env.SEND_RECOMMENDATION_ON_REGISTRATION === "false" &&
              !record.studentConfirmedAt
            ),
          studentEmail: record.studentMailSentAt ? "Enviado" : "Pendiente",
          teacherEmail: record.teacherMailSentAt ? "Enviado" : "Pendiente",
          studentMailError: record.studentMailError || "",
          teacherMailError: record.teacherMailError || ""
        }));
      const notices = {
        imported: "Carga masiva de seleccionados completada.",
        resent: "Se intentó reenviar los correos; revisa el estado actualizado en la tabla.",
        mailerror: "No fue posible enviar uno o más correos. Revisa la configuración SMTP.",
        noPending: "No hay correos pendientes para reenviar."
      };
      return response.render("admin", {
        adminEmail: request.session.adminEmail || env.ADMIN_EMAIL,
        applications,
        periods,
        selectedPeriod,
        search,
        notice: notices[String(request.query.notice || "")] || "",
        error: String(request.query.importError || ""),
        importCount: Number(request.query.importCount || 0),
        csrfToken: response.locals.csrfToken
      });
    } catch (error) {
      return next(error);
    }
  });

  app.post(
    "/admin/correos/preparar",
    requireAdmin,
    bulkMailPrepareLimiter,
    requireCsrf,
    async (request, response, next) => {
      try {
        if (env.DEMO_MODE === "true") {
          throw new Error("Los envíos masivos están deshabilitados en la demo.");
        }
        const selectedIds = Array.isArray(request.body.targetIds)
          ? request.body.targetIds
          : request.body.targetIds
            ? [request.body.targetIds]
            : [];
        if (String(request.body.source || "") !== "applications") {
          throw new Error("El envío masivo desde Seleccionados aún no está habilitado.");
        }
        const plan = buildBulkMailPlan({
          selectionMode: String(request.body.selectionMode || ""),
          audienceValue: String(request.body.audience || ""),
          periodId: String(request.body.period || ""),
          selectedIds,
          applications: await store.listApplications()
        });
        const now = Date.now();
        request.session.bulkMailPlans ||= {};
        for (const [planId, savedPlan] of Object.entries(request.session.bulkMailPlans)) {
          if (now - savedPlan.createdAt > 15 * 60 * 1000) {
            delete request.session.bulkMailPlans[planId];
          }
        }
        plan.planId = randomUUID();
        request.session.bulkMailPlans[plan.planId] = plan;
        return response.status(plan.targets.length ? 200 : 422).render("admin-mail-preview", {
          plan,
          adminEmail: request.session.adminEmail,
          csrfToken: response.locals.csrfToken
        });
      } catch (error) {
        return response.status(422).render("message", {
          title: "No se pudo preparar el envío",
          message: error.message,
          status: 422,
          success: false
        });
      }
    }
  );

  app.post(
    "/admin/correos/enviar",
    requireAdmin,
    bulkMailSendLimiter,
    requireCsrf,
    async (request, response, next) => {
      try {
        if (env.DEMO_MODE === "true") {
          return response.status(403).render("message", {
            title: "Envío masivo deshabilitado",
            message: "La demo solo permite probar correos individuales al destinatario autorizado.",
            status: 403,
            success: false
          });
        }
        const planId = String(request.body.planId || "");
        const plan = request.session.bulkMailPlans?.[planId];
        if (request.session.bulkMailPlans) delete request.session.bulkMailPlans[planId];
        if (!plan || Date.now() - plan.createdAt > 15 * 60 * 1000) {
          return response.status(410).render("message", {
            title: "La revisión venció",
            message: "Vuelve al listado y prepara nuevamente el envío.",
            status: 410,
            success: false
          });
        }
        if (!mailer.isConfigured) {
          return response.status(503).render("admin-mail-result", {
            result: {
              studentsSent: 0,
              teachersSent: 0,
              studentsFailed: 0,
              teachersFailed: 0,
              skipped: 0,
              omittedByLimit: plan.omittedByLimit,
              mailLimit: plan.mailLimit,
              error: "El envío está desactivado o SMTP no está configurado en este ambiente."
            },
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken
          });
        }
        if (mailSendInProgress) {
          return response.status(409).render("message", {
            title: "Ya hay un envío de correos en curso",
            message: "Espera a que termine antes de iniciar otro envío.",
            status: 409,
            success: false
          });
        }

        mailSendInProgress = true;
        try {
          const applications = await store.listApplications();
          const applicationsById = new Map(applications.map((application) => [application.id, application]));
          const content = contentMap(await store.listContent());
          const templates = {
            studentSubject: publicContent(content, "email.student.subject"),
            studentAcknowledgmentBody: publicContent(content, "email.student.acknowledgmentBody"),
            teacherSubject: publicContent(content, "email.teacher.subject"),
            teacherBody: publicContent(content, "email.teacher.body")
          };
          const result = {
            studentsSent: 0,
            teachersSent: 0,
            studentsFailed: 0,
            teachersFailed: 0,
            skipped: 0,
            omittedByLimit: plan.omittedByLimit,
            mailLimit: plan.mailLimit,
            error: ""
          };

          for (const target of plan.targets) {
            let application = target.applicationId
              ? applicationsById.get(target.applicationId)
              : undefined;
            if (!application) {
              result.skipped += Number(target.student) + Number(target.teacher);
              continue;
            }

            if (target.student) {
              const recipient = application.email;
              const studentName = application.nombre;
              const matchesPreview =
                recipient === target.studentRecipient?.email &&
                studentName === target.studentRecipient?.name;
              const alreadySent = Boolean(application.studentMailSentAt);
              if (!matchesPreview || alreadySent || !validEmail(recipient)) {
                result.skipped += 1;
              } else {
                try {
                  await mailer.sendStudentAcknowledgmentEmail({
                    application: { email: recipient, nombre: studentName },
                    templates
                  });
                  const sentAt = new Date().toISOString();
                  application = await store.updateApplication(application.id, {
                    studentMailSentAt: sentAt,
                    studentMailError: ""
                  });
                  applicationsById.set(application.id, application);
                  result.studentsSent += 1;
                } catch {
                  result.studentsFailed += 1;
                  await store.updateApplication(application.id, {
                    studentMailError: "No se pudo enviar el correo masivo."
                  });
                }
              }
            }

            if (target.teacher) {
              if (
                !application ||
                application.recommendation?.submittedAt ||
                (plan.selectionMode === "all" && application.teacherMailSentAt) ||
                !validEmail(application.email_profesor) ||
                application.email_profesor !== target.teacherRecipient?.email ||
                application.nombre_profesor !== target.teacherRecipient?.name
              ) {
                result.skipped += 1;
                continue;
              }
              const recommendationToken = randomBytes(32).toString("hex");
              try {
                await store.updateApplication(application.id, {
                  recommendationTokenHash: hashToken(recommendationToken),
                  teacherMailSentAt: "",
                  teacherMailError: ""
                });
                await mailer.sendRecommendationEmail({
                  application,
                  recommendationUrl: publicUrl(env, `/recomendacion/${recommendationToken}`),
                  templates
                });
                const sentAt = new Date().toISOString();
                application = await store.updateApplication(application.id, {
                  teacherMailSentAt: sentAt,
                  teacherMailError: ""
                });
                applicationsById.set(application.id, application);
                result.teachersSent += 1;
              } catch {
                result.teachersFailed += 1;
                await store.updateApplication(application.id, {
                  teacherMailError: "No se pudo enviar la solicitud de recomendación masiva."
                });
              }
            }
          }

          return response.render("admin-mail-result", {
            result,
            adminEmail: request.session.adminEmail,
            csrfToken: response.locals.csrfToken
          });
        } finally {
          mailSendInProgress = false;
        }
      } catch (error) {
        return next(error);
      }
    }
  );

  app.post("/admin/logout", requireAdmin, requireCsrf, (request, response, next) => {
    request.session.destroy((error) => {
      if (error) return next(error);
      response.clearCookie("trm.sid");
      return response.redirect("/admin/login");
    });
  });

  app.get("/admin/exportar/postulaciones", requireAdmin, async (request, response, next) => {
    try {
      const records = await store.listApplications();
      const selectedPeriod = String(request.query.period || env.TRM_PERIOD_ID || "");
      const filtered = selectedPeriod
        ? records.filter((record) => record.period === selectedPeriod)
        : records;
      const workbook = await createApplicationsWorkbook(filtered);
      response.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      response.attachment("postulaciones-trm-2027.xlsx");
      return response.send(Buffer.from(workbook));
    } catch (error) {
      return next(error);
    }
  });

  app.get("/admin/exportar/seleccionados", requireAdmin, async (_request, response, next) => {
    try {
      const records = await store.listSelected();
      const workbook = await createSelectedWorkbook(records);
      response.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      response.attachment("seleccionados-trm-21-2027.xlsx");
      return response.send(Buffer.from(workbook));
    } catch (error) {
      return next(error);
    }
  });

  app.post(
    "/admin/postulaciones/cargar",
    requireAdmin,
    upload.single("archivo"),
    requireCsrf,
    async (request, response, next) => {
      try {
        const selectedPeriod = String(request.body.period || "").trim();
        if (!selectedPeriod || !(await store.findPeriodById(selectedPeriod))) {
          return response.redirect(
            `/admin?importError=${encodeURIComponent("Selecciona un período válido antes de importar.")}`
          );
        }
        if (!request.file || !request.file.originalname.toLowerCase().endsWith(".xlsx")) {
          return response.redirect(
            `/admin?period=${encodeURIComponent(selectedPeriod)}&importError=${encodeURIComponent("Selecciona un archivo .xlsx para importar.")}`
          );
        }
        if (request.file.buffer.subarray(0, 2).toString("ascii") !== "PK") {
          return response.redirect(
            `/admin?period=${encodeURIComponent(selectedPeriod)}&importError=${encodeURIComponent("El archivo no tiene el formato .xlsx esperado.")}`
          );
        }

        const records = await importApplicationWorkbook(request.file.buffer);
        if (!records.length) {
          return response.redirect(
            `/admin?period=${encodeURIComponent(selectedPeriod)}&importError=${encodeURIComponent("El archivo no contiene postulaciones para importar.")}`
          );
        }
        const result = await store.importApplications(records, selectedPeriod);
        if (result.duplicateRuts.length) {
          const message = `No se importó ninguna fila: ${result.duplicateRuts.length} RUT ya existe(n) en el período seleccionado.`;
          return response.redirect(
            `/admin?period=${encodeURIComponent(selectedPeriod)}&importError=${encodeURIComponent(message)}`
          );
        }
        return response.redirect(
          `/admin?period=${encodeURIComponent(selectedPeriod)}&importCount=${result.importedCount}`
        );
      } catch (error) {
        if (error instanceof multer.MulterError) return next(error);
        return response.redirect(
          `/admin?period=${encodeURIComponent(String(request.body.period || ""))}&importError=${encodeURIComponent(error.message)}`
        );
      }
    }
  );

  app.post(
    "/admin/seleccionados/cargar",
    requireAdmin,
    upload.single("archivo"),
    requireCsrf,
    async (request, response, next) => {
      try {
        if (!request.file || !request.file.originalname.toLowerCase().endsWith(".xlsx")) {
          return response.status(422).render("message", {
            title: "Archivo no válido",
            message: "Selecciona un archivo .xlsx para cargar los datos.",
            status: 422,
            success: false
          });
        }
        if (request.file.buffer.subarray(0, 2).toString("ascii") !== "PK") {
          return response.status(422).render("message", {
            title: "Archivo no válido",
            message: "El archivo no tiene el formato .xlsx esperado.",
            status: 422,
            success: false
          });
        }
        const records = await importSelectedWorkbook(request.file.buffer);
        await store.replaceSelected(records);
        return response.redirect("/admin/seleccionados?notice=imported");
      } catch (error) {
        if (error instanceof multer.MulterError) return next(error);
        return response.status(422).render("message", {
          title: "No se pudo importar el archivo",
          message: error.message,
          status: 422,
          success: false
        });
      }
    }
  );

  app.post(
    "/admin/postulaciones/:id/reenviar",
    requireAdmin,
    requireCsrf,
    async (request, response, next) => {
      if (mailSendInProgress) {
        return response.status(409).render("message", {
          title: "Hay un envío de correos en curso",
          message: "Espera a que termine antes de reenviar mensajes.",
          status: 409,
          success: false
        });
      }
      mailSendInProgress = true;
      try {
        const application = await store.findApplicationById(request.params.id);
        if (!application) return response.redirect("/admin");
        const sendStudent = !application.studentMailSentAt &&
          !(confirmationRequired && application.studentConfirmedAt);
        const teacherPending =
          !application.teacherMailSentAt && !application.recommendation?.submittedAt;
        const teacherDeferred = teacherPending &&
          confirmationRequired &&
          env.SEND_RECOMMENDATION_ON_REGISTRATION === "false" &&
          !application.studentConfirmedAt;
        const sendRecommendation = teacherPending && !teacherDeferred;
        if (!sendStudent && !sendRecommendation) {
          return response.redirect("/admin?notice=noPending");
        }
        const studentToken = confirmationRequired && sendStudent
          ? randomBytes(32).toString("hex")
          : "";
        const recommendationToken = sendRecommendation ? randomBytes(32).toString("hex") : "";
        const update = {};
        if (sendStudent) {
          update.studentTokenHash = studentToken ? hashToken(studentToken) : "";
          update.studentMailError = "";
        }
        if (sendRecommendation) {
          update.recommendationTokenHash = hashToken(recommendationToken);
          update.teacherMailError = "";
        }
        await store.updateApplication(application.id, update);
        const results = await attemptApplicationEmails(
          mailer,
          store,
          application,
          { student: studentToken, recommendation: recommendationToken },
          env,
          sendRecommendation,
          sendStudent
        );
        const allPendingHandled =
          (!sendStudent || results.studentSent) &&
          (!teacherPending || results.teacherSent || results.teacherDeferred);
        return response.redirect(`/admin?notice=${allPendingHandled ? "resent" : "mailerror"}`);
      } catch (error) {
        return next(error);
      } finally {
        mailSendInProgress = false;
      }
    }
  );

  app.use((_request, response) => response.status(404).send("Página no encontrada"));
  app.use((error, _request, response, _next) => {
    console.error("Error en el sistema TRM:", error);
    if (response.headersSent) return;
    if (error instanceof multer.MulterError) {
      return response.status(error.code === "LIMIT_FILE_SIZE" ? 413 : 400).render("message", {
        title: "No se pudo procesar el archivo",
        message:
          error.code === "LIMIT_FILE_SIZE"
            ? "El archivo supera el límite permitido de 8 MB."
            : "El archivo no pudo procesarse. Verifica que sea un .xlsx válido.",
        status: error.code === "LIMIT_FILE_SIZE" ? 413 : 400,
        success: false
      });
    }
    return response.status(500).render("message", {
      title: "No se pudo completar la solicitud",
      message:
        "Ocurrió un error interno. No repitas una postulación si no sabes si quedó guardada; contacta a la coordinación para verificarla.",
      status: 500,
      success: false
    });
  });

  return app;
}
