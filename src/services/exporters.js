import ExcelJS from "exceljs";
import { calculateRutDv } from "../domain/validation.js";

export const export43Headers = [
  "Ficha",
  "RUT",
  "Correo",
  "Nombre",
  "Apellido paterno",
  "Apellido materno",
  "Curso",
  "X",
  "Estado",
  "Alumno confirma",
  "Fecha postula",
  "RBD Establecimiento",
  "Establecimiento",
  "Comuna",
  "Región",
  "Email profesor",
  "Nombre profesor",
  "Colegio Profesor",
  "Dependencia",
  "Promedio Profesor",
  ...Array.from({ length: 20 }, (_, index) => `P${index + 1}`),
  "PT",
  "Fecha carta",
  "Motivo alumno"
];

export const export34Headers = [
  "Nro.",
  "Ficha Nro",
  "RUT",
  "Nombre",
  "Apellido Paterno",
  "Apellido Materno",
  "Dirección",
  "Comuna",
  "Teléfono Móvil",
  "Teléfono",
  "Email",
  "Email Alternativo",
  "Nombre Apoderado",
  "Apellido Paterno Apoderado",
  "Apellido Materno Apoderado",
  "Teléfono Apoderado",
  "Email Apoderado",
  "RUT Profesor",
  "Nombre Profesor",
  "Email Profesor",
  "RBD Colegio",
  "Colegio",
  "Comuna colegio",
  "Prioridad Profesor",
  "Curso",
  "Promedio",
  "id estado postulacion",
  "Estado",
  "Confirma alumno",
  "Fecha postula",
  "Género",
  "Región",
  "Región Cole",
  "Motivo"
];

function configureWorkbook(workbook) {
  workbook.creator = "Sistema de postulación TRM";
  workbook.created = new Date();
  workbook.modified = new Date();
}

function styleHeaders(row) {
  row.height = 30;
  row.eachCell((cell) => {
    cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF003B71" } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
}

export function applicationExportRow(application) {
  const [region = "", comunaCode = "", rbd = ""] = (application.schoolId || "").split(";");
  const answers = application.recommendation?.answers || {};
  return [
    application.legacyFicha || application.id,
    application.rutNormalized,
    application.email,
    application.nombre,
    application.apepat,
    application.apemat,
    application.curso,
    application.legacyX || "",
    application.legacyState || "Postulación Recibida",
    application.legacyAlumnoConfirma || (application.studentConfirmedAt ? "Sí" : "Pendiente"),
    application.createdAt,
    rbd,
    application.schoolName,
    application.schoolComuna,
    region,
    application.email_profesor,
    application.nombre_profesor,
    application.recommendation?.schoolName || "",
    application.recommendation?.dependency || "",
    application.recommendation?.teacherAverage ?? "",
    ...Array.from({ length: 20 }, (_, index) => answers[`p${index + 1}`] ?? ""),
    application.legacyPt || "",
    application.recommendation?.submittedAt || "",
    application.carta
  ];
}

export async function createApplicationsWorkbook(applications) {
  const workbook = new ExcelJS.Workbook();
  configureWorkbook(workbook);
  const worksheet = workbook.addWorksheet("Postulaciones");
  worksheet.columns = export43Headers.map((header) => ({ header, width: Math.max(14, header.length + 2) }));
  styleHeaders(worksheet.getRow(1));
  worksheet.views = [{ state: "frozen", ySplit: 1 }];

  applications.forEach((application) => {
    worksheet.addRow(applicationExportRow(application));
  });
  worksheet.autoFilter = { from: "A1", to: "AQ1" };
  return workbook.xlsx.writeBuffer();
}

export async function createSelectedWorkbook(records) {
  const workbook = new ExcelJS.Workbook();
  configureWorkbook(workbook);
  const worksheet = workbook.addWorksheet("21-2027");
  worksheet.mergeCells("A1:AH1");
  worksheet.getCell("A1").value = "Postulantes TRM -  Primer Semestre 2027";
  worksheet.getCell("A1").font = { bold: true, size: 14, color: { argb: "FFFFFFFF" } };
  worksheet.getCell("A1").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF003B71" } };
  worksheet.getCell("A1").alignment = { horizontal: "center", vertical: "middle" };
  worksheet.getRow(1).height = 26;
  worksheet.addRow([]);
  worksheet.addRow(export34Headers);
  styleHeaders(worksheet.getRow(3));
  worksheet.views = [{ state: "frozen", ySplit: 3 }];

  records.forEach((record) => {
    worksheet.addRow(export34Headers.map((header) => record[header] ?? ""));
  });
  worksheet.autoFilter = { from: "A3", to: "AH3" };
  export34Headers.forEach((header, index) => {
    worksheet.getColumn(index + 1).width = Math.max(14, header.length + 2);
  });
  return workbook.xlsx.writeBuffer();
}

function excelCellText(cell) {
  const value = cell.value;
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "object") {
    if (value.text !== undefined) return String(value.text).trim();
    if (value.result !== undefined) return String(value.result).trim();
  }
  return String(value).trim();
}

function importedDate(value) {
  if (!value) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString().slice(0, 10);
}

export async function importApplicationWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error("El archivo Excel no contiene una hoja.");

  const actualHeaders = export43Headers.map((_, index) =>
    excelCellText(worksheet.getRow(1).getCell(index + 1)).replace(/^\uFEFF/, "")
  );
  if (actualHeaders.some((header, index) => header !== export43Headers[index])) {
    throw new Error("El archivo no coincide con los encabezados de 43 columnas de postulaciones.");
  }

  const records = [];
  const seen = new Set();
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    if (export43Headers.every((_, index) => !excelCellText(row.getCell(index + 1)))) continue;
    if (records.length >= 5000) throw new Error("El archivo supera el límite de 5.000 filas.");

    const values = Object.fromEntries(
      export43Headers.map((header, index) => [header, excelCellText(row.getCell(index + 1))])
    );
    const rut = values.RUT.replace(/[.\s]/g, "").toUpperCase();
    if (!/^\d{7,8}-[\dK]$/.test(rut)) {
      throw new Error(`RUT inválido en la fila ${rowNumber}.`);
    }
    if (calculateRutDv(rut.slice(0, -2)) !== rut) {
      throw new Error(`El dígito verificador del RUT no coincide en la fila ${rowNumber}.`);
    }
    if (seen.has(rut)) {
      throw new Error(`Hay RUT duplicados dentro del archivo (fila ${rowNumber}). No se importó ninguna fila.`);
    }
    seen.add(rut);

    const answers = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [
        `p${index + 1}`,
        values[`P${index + 1}`]
      ]).filter(([, answer]) => answer)
    );
    const recommendationFields = [
      values["Colegio Profesor"],
      values.Dependencia,
      values["Promedio Profesor"],
      ...Object.values(answers),
      values["Fecha carta"]
    ];
    const recommendation = recommendationFields.some(Boolean)
      ? {
          schoolName: values["Colegio Profesor"],
          dependency: values.Dependencia,
          teacherAverage: values["Promedio Profesor"],
          answers,
          submittedAt: importedDate(values["Fecha carta"])
        }
      : null;
    const region = values["Región"];
    const rbd = values["RBD Establecimiento"];

    records.push({
      rut: rut.slice(0, -2),
      rutNormalized: rut,
      nombre: values.Nombre,
      apepat: values["Apellido paterno"],
      apemat: values["Apellido materno"],
      email: values.Correo.toLowerCase(),
      curso: values.Curso,
      schoolId: `${region};;${rbd}`,
      schoolRegion: region,
      schoolRbd: rbd,
      schoolName: values.Establecimiento,
      schoolComuna: values.Comuna,
      carta: values["Motivo alumno"],
      email_profesor: values["Email profesor"].toLowerCase(),
      nombre_profesor: values["Nombre profesor"],
      createdAt: importedDate(values["Fecha postula"]),
      studentConfirmedAt: "",
      studentTokenHash: "",
      recommendationTokenHash: "",
      recommendation,
      studentMailSentAt: "",
      teacherMailSentAt: "",
      studentMailError: "",
      teacherMailError: "",
      legacyFicha: values.Ficha,
      legacyX: values.X,
      legacyState: values.Estado,
      legacyAlumnoConfirma: values["Alumno confirma"],
      legacyPt: values.PT
    });
  }

  return records;
}

export async function importSelectedWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  const worksheet = workbook.worksheets[0];
  if (!worksheet) throw new Error("El archivo Excel no contiene una hoja.");

  const headerRow = worksheet.getRow(3);
  const actualHeaders = export34Headers.map((_, index) => headerRow.getCell(index + 1).text.trim());
  if (actualHeaders.some((header, index) => header !== export34Headers[index])) {
    throw new Error("El archivo no coincide con los encabezados de 34 columnas del formato 21-2027.");
  }

  const records = [];
  const seen = new Set();
  for (let rowNumber = 4; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const row = worksheet.getRow(rowNumber);
    if (row.values.slice(1).every((value) => value === null || value === undefined || value === "")) {
      continue;
    }
    if (records.length >= 5000) throw new Error("El archivo supera el límite de 5.000 filas.");

    const record = Object.fromEntries(
      export34Headers.map((header, index) => [header, row.getCell(index + 1).text.trim()])
    );
    const rut = record.RUT.replace(/\./g, "").toUpperCase();
    if (!/^\d{7,8}-[\dK]$/.test(rut)) {
      throw new Error(`RUT inválido en la fila ${rowNumber}.`);
    }
    if (calculateRutDv(rut.slice(0, -2)) !== rut) {
      throw new Error(`El dígito verificador del RUT no coincide en la fila ${rowNumber}.`);
    }
    const duplicateKey = rut;
    if (seen.has(duplicateKey)) {
      throw new Error(`El RUT ${rut} está repetido en el archivo (fila ${rowNumber}).`);
    }
    seen.add(duplicateKey);
    record.RUT = rut;
    records.push({ rut, ...record });
  }

  return records;
}
