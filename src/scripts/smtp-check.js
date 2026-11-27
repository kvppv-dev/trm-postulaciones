import "dotenv/config";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { sendSmtpTest } from "../services/smtp-diagnostic.js";
import { DEFAULT_FROM } from "../services/smtp-transport.js";

const terminal = readline.createInterface({ input: stdin, output: stdout });
try {
  console.log("Prueba local: no lee ni modifica postulaciones y envía un solo correo.");
  console.log(`Remitente: ${process.env.SMTP_FROM || DEFAULT_FROM}`);
  const recipient = (await terminal.question("Correo de prueba que controlas: ")).trim();
  const confirmation = await terminal.question(`¿Enviar un correo a ${recipient}? Escribe ENVIAR: `);
  if (confirmation !== "ENVIAR") {
    console.log("Prueba cancelada. No se conectó al servidor ni se envió correo.");
  } else {
    await sendSmtpTest(process.env, recipient);
    console.log("El servidor SMTP aceptó el mensaje. Revisa la bandeja de entrada y spam.");
    console.log("La aceptación SMTP no confirma por sí sola la entrega en el buzón.");
  }
} catch (error) {
  console.error(`Prueba SMTP fallida${error.code ? ` (${error.code})` : ""}.`);
  console.error("Revisa host, puerto, TLS, credenciales y permisos de envío con TI UC.");
  if (!error.code) console.error(error.message);
  process.exitCode = 1;
} finally {
  terminal.close();
}
