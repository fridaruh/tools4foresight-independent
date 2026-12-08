const SENTENCES = [
  "Las empresas de logística están probando flotas autónomas en corredores industriales del norte del país.",
  "Según el informe, el costo por kilómetro cayó un cuarenta por ciento en dieciocho meses de operación piloto.",
  "Los reguladores todavía discuten quién responde ante un accidente cuando no hay conductor humano a bordo.",
  "Varios sindicatos pidieron mesas de transición para los operadores que hoy dependen de rutas de larga distancia.",
  "Analistas advierten que el cuello de botella no es la tecnología sino la infraestructura de carga y de datos.",
];

export function paragraph(i: number): string {
  return SENTENCES.map((s, k) => SENTENCES[(k + i) % SENTENCES.length]).join(" ");
}

export function bodyParagraphs(n: number): string {
  return Array.from({ length: n }, (_, i) => `<p>${paragraph(i)}</p>`).join("\n");
}

export const articleHtml = (extraHead = "") => `<!doctype html><html lang="es"><head>
<meta charset="utf-8"><title>Camiones autónomos | Diario</title>
<meta property="og:title" content="Camiones autónomos llegan al norte">
<meta property="og:description" content="Una mirada a las flotas sin conductor.">
<meta property="og:image" content="/img/camion.jpg">
<meta property="article:published_time" content="2026-03-04T10:00:00Z">${extraHead}
</head><body>
<header><nav><a href="/">Inicio</a><a href="/mx">México</a><a href="/tec">Tecnología</a></nav></header>
<main><article><h1>Camiones autónomos llegan al norte</h1>
${bodyParagraphs(6)}
</article></main>
<aside><p>Suscríbete a nuestro boletín</p></aside>
<footer><p>Todos los derechos reservados</p></footer>
</body></html>`;

export const paywallHtml = `<!doctype html><html><head><title>Análisis exclusivo</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"NewsArticle","isAccessibleForFree":false,"headline":"Análisis exclusivo"}</script>
</head><body><article><h1>Análisis exclusivo</h1><p>${paragraph(0).slice(0, 300)}</p><p>Suscríbete para seguir leyendo.</p></article></body></html>`;

export const cloudflareHtml = `<!doctype html><html><head><title>Just a moment...</title></head>
<body><div class="main-wrapper"><h1>cf-browser-verification</h1><p>Checking your browser before accessing the site.</p>
<script src="/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1"></script></div></body></html>`;

export const spaHtml = `<!doctype html><html><head><title>App</title></head>
<body><div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>
<script src="/static/main.js"></script></body></html>`;

/** PDF mínimo válido (Helvetica, una página) con una línea de texto por entrada. */
export function buildPdf(lines: string[], title?: string): Uint8Array<ArrayBuffer> {
  const esc = (s: string) => s.replace(/[\\()]/g, "\\$&");
  const stream = `BT /F1 10 Tf 12 TL 40 760 Td\n${lines.map((l) => `(${esc(l)}) Tj T*`).join("\n")}\nET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ...(title ? [`<< /Title (${esc(title)}) >>`] : []),
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R${title ? ` /Info ${objs.length} 0 R` : ""} >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out) as Uint8Array<ArrayBuffer>;
}

// Solo ASCII: el PDF de fixture usa Helvetica sin codificación declarada.
const ascii = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
export const pdfLines = (n = 14) => Array.from({ length: n }, (_, i) => ascii(paragraph(i).slice(0, 110)));
