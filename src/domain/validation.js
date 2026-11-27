export function calculateRutDv(body) {
  if (!/^\d{7,8}$/.test(body)) {
    throw new Error("Ingresa el cuerpo del RUT con 7 u 8 dígitos, sin puntos ni dígito verificador.");
  }

  let multiplier = 2;
  let sum = 0;

  for (const digit of body.split("").reverse()) {
    sum += Number(digit) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }

  const result = 11 - (sum % 11);
  const verifier = result === 11 ? "0" : result === 10 ? "K" : String(result);
  return `${body}-${verifier}`;
}

export function validateApplication(body, schoolCatalog, periodId = "26") {
  const errors = {};
  const values = { ...body };
  const required = [
    "periodo",
    "genero",
    "rut",
    "nombre",
    "apepat",
    "dianac",
    "mesnac",
    "anonac",
    "email",
    "re-email",
    "contrasena",
    "establecimiento_",
    "establecimiento",
    "curso",
    "promedio",
    "carta",
    "nombre_profesor",
    "email_profesor",
    "re-email_profesor"
  ];

  for (const key of required) {
    if (typeof body[key] !== "string" || body[key].trim() === "") {
      errors[key] = "Este campo es obligatorio.";
    }
  }

  if (body.periodo !== periodId) errors.periodo = "Selecciona un período válido.";
  if (!["H", "M", "I"].includes(body.genero)) errors.genero = "Selecciona una opción válida.";

  try {
    values.rutNormalized = calculateRutDv((body.rut || "").trim());
  } catch (error) {
    errors.rut = error.message;
  }

  for (const field of ["nombre", "apepat", "apemat"]) {
    if ((body[field] || "").length > 100) errors[field] = "Máximo 100 caracteres.";
  }
  if ((body.carta || "").length > 600) errors.carta = "Máximo 600 caracteres.";
  if ((body.contrasena || "").length > 50) errors.contrasena = "Máximo 50 caracteres.";

  const day = Number(body.dianac);
  const month = Number(body.mesnac);
  const year = Number(body.anonac);
  const birthDate = new Date(Date.UTC(year, month - 1, day));
  if (
    !Number.isInteger(day) ||
    !Number.isInteger(month) ||
    year < 1927 ||
    year > 2014 ||
    birthDate.getUTCFullYear() !== year ||
    birthDate.getUTCMonth() !== month - 1 ||
    birthDate.getUTCDate() !== day
  ) {
    errors.anonac = "Ingresa una fecha de nacimiento válida.";
  }

  for (const field of ["email", "email_profesor"]) {
    const value = body[field] || "";
    if (value.length > 50 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      errors[field] = "Ingresa un correo válido de hasta 50 caracteres.";
    }
  }
  if (body.email !== body["re-email"]) errors["re-email"] = "Los correos deben coincidir.";
  if (body.email_profesor !== body["re-email_profesor"]) {
    errors["re-email_profesor"] = "Los correos deben coincidir.";
  }

  if (!["1", "2", "3"].includes(body.curso)) errors.curso = "Selecciona un nivel válido.";
  if (!Number.isFinite(Number(body.promedio)) || Number(body.promedio) < 0) {
    errors.promedio = "Ingresa un promedio numérico igual o mayor que 0.";
  }
  if (body.privacy !== "true") errors.privacy = "Debes aceptar la política de privacidad.";

  const school = schoolCatalog?.findById(body.establecimiento);
  if (!school || school.label !== (body.establecimiento_ || "").trim()) {
    errors.establecimiento_ = "Selecciona un establecimiento del listado.";
  }

  return {
    errors,
    isValid: Object.keys(errors).length === 0,
    normalizedRut: values.rutNormalized,
    values,
    school,
    birthDate: `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`
  };
}

export function validateRecommendation(body, schoolCatalog) {
  const errors = {};
  const schoolLabel = (body.establecimiento_ || "").trim();

  if (!schoolLabel || schoolLabel.length > 100) {
    errors.establecimiento_ = "Selecciona un establecimiento del listado.";
  }
  const school = schoolCatalog?.findById(body.establecimiento);
  if (!school || school.label !== schoolLabel) {
    errors.establecimiento_ = "Selecciona un establecimiento del listado.";
  }
  if (!["municipal", "particular subvencionado", "particular pagado", "otro"].includes(body.dependencia)) {
    errors.dependencia = "Selecciona una dependencia válida.";
  }
  if (body.promedio === "" || !Number.isFinite(Number(body.promedio)) || Number(body.promedio) < 0) {
    errors.promedio = "Ingresa un promedio numérico igual o mayor que 0.";
  }

  const answers = {};
  for (let question = 1; question <= 20; question += 1) {
    const key = `p${question}`;
    if (!["1", "2", "3", "4"].includes(body[key])) {
      errors[key] = "Selecciona una respuesta entre 1 y 4.";
    } else {
      answers[key] = Number(body[key]);
    }
  }

  return {
    answers,
    errors,
    isValid: Object.keys(errors).length === 0,
    school,
    schoolId: school?.id || "",
    schoolLabel: school?.label || schoolLabel,
    dependency: body.dependencia,
    teacherAverage: Number(body.promedio)
  };
}
