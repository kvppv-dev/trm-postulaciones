import "dotenv/config";
import path from "node:path";
import { createApp } from "./app.js";
import { createMailer } from "./services/mailer.js";
import { loadSchoolCatalog } from "./services/school-catalog.js";
import { createWorkbookStore } from "./services/workbook-store.js";
import { siteContentFields } from "./services/site-content.js";
import { validateDemoConfiguration } from "./services/demo-access.js";

async function start() {
  const env = process.env;
  env.NODE_ENV ||= "development";
  validateDemoConfiguration(env);
  const demo = env.DEMO_MODE === "true";
  if (demo && !env.PUBLIC_BASE_URL && env.RENDER_EXTERNAL_URL) {
    env.PUBLIC_BASE_URL = env.RENDER_EXTERNAL_URL;
  }
  if (env.NODE_ENV === "production") {
    const missing = [
      ["SESSION_SECRET", env.SESSION_SECRET],
      ["ADMIN_EMAIL", env.ADMIN_EMAIL],
      ["ADMIN_PASSWORD_HASH", env.ADMIN_PASSWORD_HASH],
      ...(!demo ? [
        ["SMTP_HOST", env.SMTP_HOST],
        ["SMTP_USER", env.SMTP_USER],
        ["SMTP_PASSWORD", env.SMTP_PASSWORD],
        ["RECAPTCHA_SITE_KEY", env.RECAPTCHA_SITE_KEY],
        ["RECAPTCHA_SECRET_KEY", env.RECAPTCHA_SECRET_KEY]
      ] : []),
      ["PUBLIC_BASE_URL", env.PUBLIC_BASE_URL]
    ].filter(([, value]) => !value);
    if (missing.length) {
      throw new Error(`Falta configurar en .env: ${missing.map(([key]) => key).join(", ")}.`);
    }
    if (env.SESSION_SECRET.length < 32) {
      throw new Error("SESSION_SECRET debe tener al menos 32 caracteres.");
    }
    let publicBaseUrl;
    try {
      publicBaseUrl = new URL(env.PUBLIC_BASE_URL);
    } catch {
      throw new Error("PUBLIC_BASE_URL debe ser una URL HTTPS válida.");
    }
    if (
      !(publicBaseUrl.protocol === "https:" || (demo && publicBaseUrl.protocol === "http:")) ||
      publicBaseUrl.pathname !== "/" ||
      publicBaseUrl.search ||
      publicBaseUrl.hash
    ) {
      throw new Error(
        demo
          ? "PUBLIC_BASE_URL debe ser el origen público HTTP o HTTPS, sin rutas ni parámetros."
          : "PUBLIC_BASE_URL debe ser el origen HTTPS público, sin rutas ni parámetros."
      );
    }
  }

  const dataFile = path.resolve(demo ? "./private/trm-demo.xlsx" : env.DATA_FILE || "./private/trm-data.xlsx");
  const schoolFile = path.resolve("./docs/referencia/colegios.csv");
  const store = createWorkbookStore(dataFile);
  const schoolCatalog = await loadSchoolCatalog(schoolFile);
  await store.initialize({
    administrator:
      env.ADMIN_EMAIL && env.ADMIN_PASSWORD_HASH
        ? { email: env.ADMIN_EMAIL, passwordHash: env.ADMIN_PASSWORD_HASH }
        : undefined,
    defaultPeriod: {
      id: env.TRM_PERIOD_ID || "26",
      label: env.TRM_PERIOD_LABEL || "TRM I 2027"
    },
    defaultContent: siteContentFields
  });

  const app = createApp({
    env,
    mailer: createMailer(env),
    schoolCatalog,
    store
  });
  const port = Number(env.PORT || env.APP_PORT || 3000);
  const host = env.HOST || undefined;
  app.listen(port, host, () => console.log(`TRM disponible en http://${host || "localhost"}:${port}`));
}

start().catch((error) => {
  console.error("No se pudo iniciar TRM:", error.message);
  process.exitCode = 1;
});
