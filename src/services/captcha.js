export async function verifyCaptcha(token, remoteAddress, env = process.env) {
  if (
    env.DEMO_MODE === "true" &&
    !env.RECAPTCHA_SITE_KEY &&
    !env.RECAPTCHA_SECRET_KEY
  ) return true;
  if (env.NODE_ENV === "development" && !env.RECAPTCHA_SECRET_KEY) return true;
  if (!env.RECAPTCHA_SECRET_KEY) {
    throw new Error("reCAPTCHA no está configurado para este entorno.");
  }
  if (!token) return false;

  const body = new URLSearchParams({
    secret: env.RECAPTCHA_SECRET_KEY,
    response: token
  });
  if (remoteAddress) body.set("remoteip", remoteAddress);

  const response = await fetch("https://www.google.com/recaptcha/api/siteverify", {
    method: "POST",
    body,
    signal: AbortSignal.timeout(7000)
  });
  if (!response.ok) throw new Error("No fue posible verificar reCAPTCHA.");
  const result = await response.json();
  return result.success === true;
}
