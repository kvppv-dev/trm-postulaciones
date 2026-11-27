import ExcelJS from "exceljs";
import { access, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";

const APPLICATION_SHEET = "Postulaciones";
const SELECTED_SHEET = "Seleccionados";
const USERS_SHEET = "Usuarios";
const PERIODS_SHEET = "Periodos";
const CONTENT_SHEET = "Contenido";
const APPLICATION_COLUMNS = ["Ficha", "RUT normalizado", "Período", "Datos"];
const SELECTED_COLUMNS = ["RUT", "Datos"];
const USER_COLUMNS = ["Correo", "Datos"];
const PERIOD_COLUMNS = ["ID", "Etiqueta", "Inicio", "Término"];
const CONTENT_COLUMNS = ["Clave", "Borrador", "Publicado", "Actualizado"];

function ensureSheet(workbook, name, headers) {
  let worksheet = workbook.getWorksheet(name);
  if (!worksheet) {
    worksheet = workbook.addWorksheet(name);
    worksheet.addRow(headers);
  }
  return worksheet;
}

function sheetRecords(worksheet) {
  const records = [];
  for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
    const jsonValue = worksheet.getCell(rowNumber, 4).value;
    if (typeof jsonValue === "string" && jsonValue) records.push(JSON.parse(jsonValue));
  }
  return records;
}

export function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export function createWorkbookStore(filePath) {
  const absolutePath = path.resolve(filePath);
  let writeQueue = Promise.resolve();

  async function readWorkbook() {
    const workbook = new ExcelJS.Workbook();
    try {
      await access(absolutePath);
      await workbook.xlsx.readFile(absolutePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    ensureSheet(workbook, APPLICATION_SHEET, APPLICATION_COLUMNS);
    ensureSheet(workbook, SELECTED_SHEET, SELECTED_COLUMNS);
    ensureSheet(workbook, USERS_SHEET, USER_COLUMNS);
    ensureSheet(workbook, PERIODS_SHEET, PERIOD_COLUMNS);
    ensureSheet(workbook, CONTENT_SHEET, CONTENT_COLUMNS);
    return workbook;
  }

  function readJsonRows(worksheet, jsonColumn = 2) {
    const records = [];
    for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
      const value = worksheet.getCell(rowNumber, jsonColumn).value;
      if (typeof value === "string" && value) records.push(JSON.parse(value));
    }
    return records;
  }

  async function persist(workbook) {
    const directory = path.dirname(absolutePath);
    await mkdir(directory, { recursive: true });
    const temporaryPath = `${absolutePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await workbook.xlsx.writeFile(temporaryPath);
      await rename(temporaryPath, absolutePath);
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw new Error(`No fue posible guardar el libro de postulaciones: ${error.message}`, {
        cause: error
      });
    }
  }

  function serialize(operation) {
    const result = writeQueue.then(operation);
    writeQueue = result.catch(() => {});
    return result;
  }

  return {
    async initialize({ administrator, defaultPeriod, defaultContent = [] } = {}) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const users = workbook.getWorksheet(USERS_SHEET);
        if (administrator && users.rowCount === 1) {
          users.addRow([
            administrator.email.toLowerCase(),
            JSON.stringify({
              email: administrator.email.toLowerCase(),
              passwordHash: administrator.passwordHash,
              createdAt: new Date().toISOString()
            })
          ]);
        }
        const periods = workbook.getWorksheet(PERIODS_SHEET);
        if (defaultPeriod && periods.rowCount === 1) {
          periods.addRow([
            defaultPeriod.id,
            defaultPeriod.label,
            defaultPeriod.startDate || "",
            defaultPeriod.endDate || ""
          ]);
        }
        const content = workbook.getWorksheet(CONTENT_SHEET);
        if (content.rowCount === 1 && defaultContent.length) {
          for (const item of defaultContent) {
            content.addRow([item.key, item.value, item.value, new Date().toISOString()]);
          }
        }
        await persist(workbook);
      });
    },

    async createApplication(record) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(APPLICATION_SHEET);
        const records = sheetRecords(worksheet);
        const duplicate = records.find(
          (existing) =>
            existing.period === record.period && existing.rutNormalized === record.rutNormalized
        );
        if (duplicate) return { duplicate: true, record: duplicate };

        const sequence =
          records.filter((existing) => existing.period === record.period).length + 1;
        const savedRecord = {
          ...record,
          id: `TRM${record.period}-${String(sequence).padStart(6, "0")}`
        };
        worksheet.addRow([
          savedRecord.id,
          savedRecord.rutNormalized,
          savedRecord.period,
          JSON.stringify(savedRecord)
        ]);
        await persist(workbook);
        return { duplicate: false, record: savedRecord };
      });
    },

    async importApplications(records, periodId) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(APPLICATION_SHEET);
        const existingRecords = sheetRecords(worksheet);
        const periodRecords = existingRecords.filter((record) => record.period === periodId);
        const existingRuts = new Set(periodRecords.map((record) => record.rutNormalized));
        const incomingRuts = new Set();
        const duplicateRuts = [];
        for (const record of records) {
          if (existingRuts.has(record.rutNormalized) || incomingRuts.has(record.rutNormalized)) {
            duplicateRuts.push(record.rutNormalized);
          }
          incomingRuts.add(record.rutNormalized);
        }
        if (duplicateRuts.length) return { importedCount: 0, duplicateRuts };

        const firstSequence = periodRecords.length + 1;
        records.forEach((record, index) => {
          const savedRecord = {
            ...record,
            period: periodId,
            id: `TRM${periodId}-${String(firstSequence + index).padStart(6, "0")}`
          };
          worksheet.addRow([
            savedRecord.id,
            savedRecord.rutNormalized,
            savedRecord.period,
            JSON.stringify(savedRecord)
          ]);
        });
        if (records.length) await persist(workbook);
        return { importedCount: records.length, duplicateRuts: [] };
      });
    },

    async listApplications() {
      await writeQueue;
      const workbook = await readWorkbook();
      return sheetRecords(workbook.getWorksheet(APPLICATION_SHEET));
    },

    async findApplicationById(id) {
      const records = await this.listApplications();
      return records.find((record) => record.id === id);
    },

    async findByTokenHash(field, tokenHash) {
      if (!["studentTokenHash", "recommendationTokenHash"].includes(field)) {
        throw new Error("Tipo de token no permitido.");
      }
      const records = await this.listApplications();
      return records.find((record) => record[field] === tokenHash);
    },

    async updateApplication(id, update) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(APPLICATION_SHEET);
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          if (worksheet.getCell(rowNumber, 1).value !== id) continue;
          const current = JSON.parse(worksheet.getCell(rowNumber, 4).value);
          const updated = { ...current, ...update };
          worksheet.getCell(rowNumber, 2).value = updated.rutNormalized;
          worksheet.getCell(rowNumber, 3).value = updated.period;
          worksheet.getCell(rowNumber, 4).value = JSON.stringify(updated);
          await persist(workbook);
          return updated;
        }
        return undefined;
      });
    },

    async confirmStudent(tokenHash, confirmedAt, recommendationTokenHash = "", deferRecommendation = false) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(APPLICATION_SHEET);
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          const currentValue = worksheet.getCell(rowNumber, 4).value;
          if (typeof currentValue !== "string" || !currentValue) continue;
          const current = JSON.parse(currentValue);
          if (current.studentTokenHash !== tokenHash || current.studentConfirmedAt) continue;

          const sendDeferredRecommendation =
            deferRecommendation && !current.recommendationTokenHash;
          const updated = {
            ...current,
            studentTokenHash: "",
            studentConfirmedAt: confirmedAt,
            ...(sendDeferredRecommendation ? { recommendationTokenHash } : {})
          };
          worksheet.getCell(rowNumber, 4).value = JSON.stringify(updated);
          await persist(workbook);
          return { record: updated, recommendationDeferred: sendDeferredRecommendation };
        }
        return undefined;
      });
    },

    async submitRecommendation(tokenHash, recommendation) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(APPLICATION_SHEET);
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          const current = JSON.parse(worksheet.getCell(rowNumber, 4).value);
          if (
            current.recommendationTokenHash !== tokenHash ||
            current.recommendation?.submittedAt
          ) {
            continue;
          }

          const updated = {
            ...current,
            recommendationTokenHash: "",
            recommendation
          };
          worksheet.getCell(rowNumber, 4).value = JSON.stringify(updated);
          await persist(workbook);
          return updated;
        }
        return undefined;
      });
    },

    async listSelected() {
      await writeQueue;
      const workbook = await readWorkbook();
      const worksheet = workbook.getWorksheet(SELECTED_SHEET);
      const records = [];
      for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
        const data = worksheet.getCell(rowNumber, 2).value;
        if (typeof data === "string" && data) records.push(JSON.parse(data));
      }
      return records;
    },

    async replaceSelected(records) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(SELECTED_SHEET);
        while (worksheet.rowCount > 1) worksheet.spliceRows(2, 1);
        for (const record of records) worksheet.addRow([record.rut, JSON.stringify(record)]);
        await persist(workbook);
      });
    },

    async updateSelected(rut, record) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(SELECTED_SHEET);
        const normalizedRut = String(rut).replace(/\./g, "").toUpperCase();
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          if (String(worksheet.getCell(rowNumber, 1).value).toUpperCase() !== normalizedRut) {
            continue;
          }
          const currentValue = worksheet.getCell(rowNumber, 2).value;
          const current = typeof currentValue === "string" ? JSON.parse(currentValue) : {};
          const updated = { ...current, ...record };
          const newRut = String(updated.RUT || "").replace(/\./g, "").toUpperCase();
          const duplicate = Array.from({ length: worksheet.rowCount - 1 }, (_, index) => index + 2)
            .some(
              (candidateRow) =>
                candidateRow !== rowNumber &&
                String(worksheet.getCell(candidateRow, 1).value).toUpperCase() === newRut
            );
          if (duplicate) throw new Error("Ya existe un seleccionado con ese RUT.");
          updated.RUT = newRut;
          worksheet.getCell(rowNumber, 1).value = newRut;
          worksheet.getCell(rowNumber, 2).value = JSON.stringify(updated);
          await persist(workbook);
          return updated;
        }
        return undefined;
      });
    },

    async listUsers() {
      await writeQueue;
      const workbook = await readWorkbook();
      return readJsonRows(workbook.getWorksheet(USERS_SHEET));
    },

    async findUserByEmail(email) {
      const normalizedEmail = String(email).trim().toLowerCase();
      return (await this.listUsers()).find((user) => user.email === normalizedEmail);
    },

    async createUser(user) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(USERS_SHEET);
        const normalizedEmail = user.email.trim().toLowerCase();
        const duplicate = readJsonRows(worksheet).some(
          (existing) => existing.email === normalizedEmail
        );
        if (duplicate) return { duplicate: true };
        const saved = {
          ...user,
          email: normalizedEmail,
          createdAt: new Date().toISOString()
        };
        worksheet.addRow([normalizedEmail, JSON.stringify(saved)]);
        await persist(workbook);
        return { duplicate: false, user: saved };
      });
    },

    async listPeriods() {
      await writeQueue;
      const workbook = await readWorkbook();
      const worksheet = workbook.getWorksheet(PERIODS_SHEET);
      return Array.from({ length: worksheet.rowCount - 1 }, (_, index) => {
        const row = worksheet.getRow(index + 2);
        return {
          id: String(row.getCell(1).value || ""),
          label: String(row.getCell(2).value || ""),
          startDate: String(row.getCell(3).value || ""),
          endDate: String(row.getCell(4).value || "")
        };
      });
    },

    async findPeriodById(id) {
      return (await this.listPeriods()).find((period) => period.id === String(id));
    },

    async savePeriod(period) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(PERIODS_SHEET);
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          if (String(worksheet.getCell(rowNumber, 1).value) !== String(period.id)) continue;
          worksheet.getCell(rowNumber, 2).value = period.label;
          worksheet.getCell(rowNumber, 3).value = period.startDate || "";
          worksheet.getCell(rowNumber, 4).value = period.endDate || "";
          await persist(workbook);
          return period;
        }
        worksheet.addRow([
          String(period.id),
          period.label,
          period.startDate || "",
          period.endDate || ""
        ]);
        await persist(workbook);
        return period;
      });
    },

    async listContent() {
      await writeQueue;
      const workbook = await readWorkbook();
      const worksheet = workbook.getWorksheet(CONTENT_SHEET);
      return Array.from({ length: worksheet.rowCount - 1 }, (_, index) => {
        const row = worksheet.getRow(index + 2);
        return {
          key: String(row.getCell(1).value || ""),
          draft: String(row.getCell(2).value ?? ""),
          published: String(row.getCell(3).value ?? ""),
          updatedAt: String(row.getCell(4).value || "")
        };
      });
    },

    async saveContent(items) {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(CONTENT_SHEET);
        const rowsByKey = new Map();
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          rowsByKey.set(String(worksheet.getCell(rowNumber, 1).value), rowNumber);
        }
        for (const item of items) {
          if (!item.key || typeof item.draft !== "string") {
            throw new Error("El contenido enviado no es válido.");
          }
          const existingRow = rowsByKey.get(item.key);
          if (existingRow) {
            worksheet.getCell(existingRow, 2).value = item.draft;
            worksheet.getCell(existingRow, 4).value = new Date().toISOString();
          } else {
            worksheet.addRow([item.key, item.draft, "", new Date().toISOString()]);
          }
        }
        await persist(workbook);
      });
    },

    async publishContent() {
      return serialize(async () => {
        const workbook = await readWorkbook();
        const worksheet = workbook.getWorksheet(CONTENT_SHEET);
        for (let rowNumber = 2; rowNumber <= worksheet.rowCount; rowNumber += 1) {
          worksheet.getCell(rowNumber, 3).value = worksheet.getCell(rowNumber, 2).value;
        }
        await persist(workbook);
      });
    }
  };
}
