import { readFile } from "node:fs/promises";
import { parse } from "csv-parse/sync";

function normalizeText(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .trim();
}

export async function loadSchoolCatalog(filePath) {
  const content = await readFile(filePath, "utf8");
  const rows = parse(content, {
    bom: true,
    columns: true,
    skip_empty_lines: true,
    trim: true
  });
  const schools = rows.map((row) => {
    const school = {
      id: `${row.region};${row.comuna_codigo};${row.rbd}`,
      rbd: row.rbd,
      region: row.region,
      comunaCode: row.comuna_codigo,
      name: row.nombre,
      comuna: row.comuna,
      label: `${row.rbd}-${row.nombre} [ ${row.comuna} ]`
    };
    school.searchText = normalizeText(`${school.rbd} ${school.name} ${school.comuna}`);
    return school;
  });
  const schoolsById = new Map(schools.map((school) => [school.id, school]));

  return {
    findById(id) {
      return schoolsById.get(id);
    },
    search(query, { minimumLength = 3, limit = 12 } = {}) {
      const normalizedQuery = normalizeText(query);
      if (normalizedQuery.length < minimumLength) return [];
      return schools
        .filter((school) => school.searchText.includes(normalizedQuery))
        .slice(0, limit)
        .map(({ id, label }) => ({ id, label }));
    }
  };
}
