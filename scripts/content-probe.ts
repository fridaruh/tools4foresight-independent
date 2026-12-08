/**
 * Prueba manual contra la red real: npx tsx scripts/content-probe.ts <url>
 * (JINA_API_KEY se lee del entorno; sin ella el intento de Jina sale "skipped").
 */
import { retrieveContent } from "../src/lib/content";

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error("uso: npx tsx scripts/content-probe.ts <url>");
    process.exit(1);
  }
  const r = await retrieveContent(url);
  console.log(JSON.stringify(r.attempts, null, 2));
  if (!r.ok) return console.log("FALLÓ:", r.reason);
  console.log(`\nvía ${r.via} | ${r.contentType} | ${r.finalUrl}`);
  console.log("título:", r.title, "\ndescripción:", r.description, "\nimagen:", r.imageUrl, "\nfecha:", r.articlePublishedAt);
  console.log(`\n--- bodyText (${r.bodyText.length} chars) ---\n${r.bodyText.slice(0, 1200)}`);
}
main();
