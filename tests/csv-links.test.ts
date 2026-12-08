import { describe, expect, it } from "vitest";
import {
  CsvFormatError,
  CsvTooLargeError,
  MAX_CSV_ROWS,
  parseAddedAt,
  parseCsvLinks,
  parseLinkList,
  parseLinks,
} from "@/lib/csv-links";
import { InvalidLinkError, normalizeLinkUrl } from "@/lib/signal-input";

const NOW = new Date("2026-06-15T10:00:00Z");

describe("parseCsvLinks", () => {
  it("lee encabezado en español con nota y fecha", () => {
    const csv = "url,nota,fecha\nhttps://example.com/a,Útil,2026-03-01\nexample.com/b,,\n";
    const r = parseCsvLinks(csv, NOW);
    expect(r.invalid).toEqual([]);
    expect(r.rows.map((x) => [x.url, x.notes, x.addedAt?.toISOString()])).toEqual([
      ["https://example.com/a", "Útil", "2026-03-01T12:00:00.000Z"],
      ["https://example.com/b", null, undefined],
    ]);
  });

  it("acepta encabezados en inglés, mayúsculas y columnas en otro orden", () => {
    const csv = "Date,Note,URL\n2026-01-02,hola,https://example.com/x";
    const [row] = parseCsvLinks(csv, NOW).rows;
    expect(row.url).toBe("https://example.com/x");
    expect(row.notes).toBe("hola");
    expect(row.addedAt?.toISOString()).toBe("2026-01-02T12:00:00.000Z");
  });

  it("sin encabezado: la primera columna es la URL y el resto se ignora", () => {
    const r = parseCsvLinks("https://example.com/a,nota\nexample.com/b", NOW);
    expect(r.rows.map((x) => x.url)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(r.rows[0].notes).toBeNull();
  });

  it("encabezado sin columna url es un error de formato", () => {
    expect(() => parseCsvLinks("nota,fecha\nx,2026-01-01", NOW)).toThrow(CsvFormatError);
  });

  it("comillas: comas, saltos de línea y comillas escapadas dentro de la celda", () => {
    const csv = 'url,nota\nhttps://example.com/a,"uno, dos\ny ""tres"""\nhttps://example.com/b,x';
    const r = parseCsvLinks(csv, NOW);
    expect(r.rows[0].notes).toBe('uno, dos\ny "tres"');
    expect(r.rows[1].url).toBe("https://example.com/b");
    // la línea reportada es donde empieza la fila, no el conteo de registros
    expect(r.rows[1].line).toBe(4);
  });

  it("URL con coma dentro de comillas", () => {
    const r = parseCsvLinks('url\n"https://example.com/a?x=1,2"', NOW);
    expect(r.rows[0].url).toBe("https://example.com/a?x=1,2");
  });

  it("separador punto y coma (Excel en español)", () => {
    const r = parseCsvLinks("url;nota;fecha\nhttps://example.com/a;con, coma;01/03/2026", NOW);
    expect(r.invalid).toEqual([]);
    expect(r.rows[0].notes).toBe("con, coma");
    expect(r.rows[0].addedAt?.toISOString()).toBe("2026-03-01T12:00:00.000Z");
  });

  it("BOM y CRLF", () => {
    const r = parseCsvLinks("﻿url,nota\r\nhttps://example.com/a,hola\r\n", NOW);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].notes).toBe("hola");
  });

  it("filas inválidas se reportan con su línea y el resto sigue", () => {
    const csv = "url,fecha\nhttps://example.com/a,2026-01-01\nno es una url,\nhttps://example.com/c,2099-01-01\nhttps://example.com/d,ayer";
    const r = parseCsvLinks(csv, NOW);
    expect(r.rows.map((x) => x.url)).toEqual(["https://example.com/a"]);
    expect(r.invalid.map((x) => x.line)).toEqual([3, 4, 5]);
    expect(r.invalid[0].reason).toBe("Ese texto no es una URL válida.");
    expect(r.invalid[1].reason).toMatch(/futura/);
    expect(r.invalid[2].reason).toMatch(/no reconocida/);
  });

  it("repetidas en el lote cuentan aparte (la primera gana, incluso tras normalizar)", () => {
    const r = parseCsvLinks("url\nhttps://Example.com/a#x\nexample.com/a?utm_source=tw\nexample.com/b", NOW);
    expect(r.rows.map((x) => x.url)).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(r.repeatedInBatch).toBe(1);
  });

  it("nota demasiado larga invalida la fila", () => {
    const r = parseCsvLinks(`url,nota\nhttps://example.com/a,${"x".repeat(2001)}`, NOW);
    expect(r.rows).toHaveLength(0);
    expect(r.invalid[0].reason).toMatch(/nota/);
  });

  it("acepta exactamente el máximo y rechaza más (el encabezado no cuenta)", () => {
    const body = (n: number) =>
      "url\n" + Array.from({ length: n }, (_, i) => `https://example.com/${i}`).join("\n");
    expect(parseCsvLinks(body(MAX_CSV_ROWS), NOW).rows).toHaveLength(MAX_CSV_ROWS);
    expect(() => parseCsvLinks(body(MAX_CSV_ROWS + 1), NOW)).toThrow(CsvTooLargeError);
  });

  it("texto vacío -> sin filas", () => {
    expect(parseCsvLinks("", NOW)).toEqual({ rows: [], invalid: [], repeatedInBatch: 0 });
  });
});

describe("parseLinkList", () => {
  it("una URL por línea, ignora vacías, normaliza y deduplica", () => {
    const r = parseLinkList("https://example.com/a\n\n  example.com/a  \nnope\nexample.com/b,c\n");
    expect(r.rows.map((x) => x.url)).toEqual(["https://example.com/a", "https://example.com/b,c"]);
    expect(r.repeatedInBatch).toBe(1);
    expect(r.invalid).toEqual([{ line: 4, raw: "nope", reason: "Ese texto no es una URL válida." }]);
  });

  it("rechaza más de 1000 líneas", () => {
    const text = Array.from({ length: MAX_CSV_ROWS + 1 }, (_, i) => `https://example.com/${i}`).join("\n");
    expect(() => parseLinks("list", text)).toThrow(CsvTooLargeError);
  });
});

describe("parseAddedAt", () => {
  it("vacía -> null (ahora)", () => {
    expect(parseAddedAt("  ", NOW)).toBeNull();
  });

  it("YYYY-MM-DD, DD/MM/YYYY e ISO", () => {
    expect(parseAddedAt("2026-03-01", NOW)?.toISOString()).toBe("2026-03-01T12:00:00.000Z");
    expect(parseAddedAt("01/03/2026", NOW)?.toISOString()).toBe("2026-03-01T12:00:00.000Z");
    expect(parseAddedAt("5/12/2025", NOW)?.toISOString()).toBe("2025-12-05T12:00:00.000Z");
    expect(parseAddedAt("2026-03-01T10:30:00Z", NOW)?.toISOString()).toBe("2026-03-01T10:30:00.000Z");
    expect(parseAddedAt("2026-03-01T10:30:00-06:00", NOW)?.toISOString()).toBe("2026-03-01T16:30:00.000Z");
  });

  it("DD/MM/YYYY es día primero: 13/01 es válido, 01/13 no", () => {
    expect(parseAddedAt("13/01/2026", NOW)).not.toBeNull();
    expect(() => parseAddedAt("01/13/2026", NOW)).toThrow(InvalidLinkError);
  });

  it("calendario imposible, formato raro y años absurdos", () => {
    expect(() => parseAddedAt("2026-02-30", NOW)).toThrow(/inválida/);
    expect(() => parseAddedAt("31/04/2026", NOW)).toThrow(/inválida/);
    expect(() => parseAddedAt("0024-01-01", NOW)).toThrow(/inválida/);
    expect(() => parseAddedAt("marzo 2026", NOW)).toThrow(/no reconocida/);
  });

  it("rechaza fechas futuras; hoy y mañana-UTC (zona horaria) se aceptan acotadas a ahora", () => {
    expect(() => parseAddedAt("2026-06-17", NOW)).toThrow(/futura/);
    expect(() => parseAddedAt("2027-01-01T00:00:00Z", NOW)).toThrow(/futura/);
    expect(parseAddedAt("2026-06-15", NOW)?.toISOString()).toBe("2026-06-15T10:00:00.000Z");
    expect(parseAddedAt("2026-06-16", NOW)?.toISOString()).toBe("2026-06-15T10:00:00.000Z");
  });
});

describe("normalizeLinkUrl (base de la deduplicación)", () => {
  it("esquema por defecto, host en minúsculas, sin fragmento", () => {
    expect(normalizeLinkUrl("  EXAMPLE.com/Path#sec ")).toBe("https://example.com/Path");
  });

  it("quita utm_* y ids de clic, conserva el resto de parámetros", () => {
    expect(normalizeLinkUrl("https://example.com/a?utm_source=x&id=7&fbclid=abc&UTM_medium=y")).toBe(
      "https://example.com/a?id=7",
    );
    expect(normalizeLinkUrl("https://example.com/a?utm_source=x")).toBe("https://example.com/a");
  });

  it("no toca la barra final ni el path (distinguen páginas)", () => {
    expect(normalizeLinkUrl("https://example.com/a/")).not.toBe(normalizeLinkUrl("https://example.com/a"));
  });

  it("dos escrituras del mismo enlace dan la misma URL", () => {
    const variants = ["example.com/a", "https://EXAMPLE.com/a#x", "http://example.com/a".replace("http", "https"), "https://example.com/a?utm_campaign=z"];
    expect(new Set(variants.map(normalizeLinkUrl)).size).toBe(1);
  });

  it("rechaza vacío, esquemas no http y hosts sin punto", () => {
    expect(() => normalizeLinkUrl("")).toThrow(InvalidLinkError);
    expect(() => normalizeLinkUrl("ftp://example.com/a")).toThrow(InvalidLinkError);
    expect(() => normalizeLinkUrl("localhost")).toThrow(InvalidLinkError);
  });
});
