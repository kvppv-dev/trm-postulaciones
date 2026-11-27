import bcrypt from "bcryptjs";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";

const terminal = readline.createInterface({ input: stdin, output: stdout });
const password = await terminal.question("Contraseña inicial del administrador: ");
terminal.close();

if (password.length < 12) {
  console.error("Usa una contraseña de al menos 12 caracteres.");
  process.exitCode = 1;
} else {
  console.log(await bcrypt.hash(password, 12));
}
