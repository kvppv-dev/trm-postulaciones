import bcrypt from "bcryptjs";
import { timingSafeEqual } from "node:crypto";

export function validateDemoConfiguration(env) {
  if (env.DEMO_MODE !== "true") return;
  if (
    !env.DEMO_USER ||
    env.DEMO_USER.includes(":") ||
    !/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(env.DEMO_PASSWORD_HASH || "")
  ) {
    throw new Error("La demo requiere DEMO_USER y DEMO_PASSWORD_HASH (bcrypt).");
  }
}

export function demoAccess(env) {
  validateDemoConfiguration(env);
  return async (request, response, next) => {
    response.set("Cache-Control", "no-store");
    response.set("X-Robots-Tag", "noindex, nofollow");
    if (request.path === "/healthz") return next();
    const authorization = request.get("authorization") || "";
    if (authorization.startsWith("Basic ")) {
      const credentials = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const separator = credentials.indexOf(":");
      const user = Buffer.from(credentials.slice(0, separator));
      const expectedUser = Buffer.from(env.DEMO_USER);
      if (
        separator >= 0 &&
        user.length === expectedUser.length &&
        timingSafeEqual(user, expectedUser) &&
        await bcrypt.compare(credentials.slice(separator + 1), env.DEMO_PASSWORD_HASH)
      ) {
        return next();
      }
    }
    response.set("WWW-Authenticate", 'Basic realm="TRM revision", charset="UTF-8"');
    return response.status(401).send("Acceso restringido al ambiente de revisión TRM.");
  };
}
