import nodemailer from "nodemailer";

export const DEFAULT_FROM =
  '"[no-reply]Contacto Taller de Razonamiento Matemático" <gestionescolarmat@uc.cl>';

export function createSmtpTransport(env) {
  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: Number(env.SMTP_PORT || 587),
    secure: env.SMTP_SECURE === "true",
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD },
    disableFileAccess: true,
    disableUrlAccess: true,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000
  });
}
