import { createSmtpTransport, DEFAULT_FROM } from "./smtp-transport.js";

export async function sendSmtpTest(env, recipient, transportFactory = createSmtpTransport) {
  if (env.NODE_ENV !== "development" || env.DEMO_MODE === "true") {
    throw new Error("La prueba requiere NODE_ENV=development y DEMO_MODE=false.");
  }
  const missing = ["SMTP_HOST", "SMTP_USER", "SMTP_PASSWORD"].filter((key) => !env[key]);
  if (missing.length) throw new Error(`Falta configurar: ${missing.join(", ")}.`);
  const port = Number(env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SMTP_PORT debe ser un puerto válido.");
  }
  if (!["true", "false"].includes(env.SMTP_SECURE || "false")) {
    throw new Error("SMTP_SECURE debe ser true o false.");
  }
  if (typeof recipient !== "string" || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(recipient)) {
    throw new Error("Indica un único correo destinatario válido.");
  }
  const transport = transportFactory(env);
  try {
    await transport.verify();
    const result = await transport.sendMail({
      from: env.SMTP_FROM || DEFAULT_FROM,
      to: recipient,
      subject: "[TRM] Prueba de conexión SMTP",
      text: "Correo de prueba"
    });
    if (!result.accepted?.length || result.rejected?.length || result.pending?.length) {
      throw new Error("El servidor SMTP no aceptó el destinatario. No repitas el envío sin revisar su estado.");
    }
    return { messageId: result.messageId };
  } finally {
    transport.close();
  }
}
