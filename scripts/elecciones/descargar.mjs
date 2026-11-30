#!/usr/bin/env node
/**
 * Descarga los archivos originales del mapa «voto y renta por sección censal
 * en Canarias», para conservar la procedencia de cada cifra.
 *
 *   node scripts/elecciones/descargar.mjs
 *   node scripts/elecciones/preparar.mjs
 *
 * Guarda los originales en scripts/elecciones/crudo/ (no se suben al
 * repositorio: el seccionado del INE pesa unos 65 MB por año) y anota la URL
 * y la hora de cada descarga en crudo/FUENTES.txt.
 */
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';

const FUENTES = {
  // Ministerio del Interior, difundido por RTVE: votos por candidatura y sección (toda España)
  'rtve_2023-mapa-secciones-censales.json':
    'https://resultados-elecciones.rtve.es/datos/congreso/2023/7/mapa/2023-mapa-secciones-censales.json',
  'rtve_2026-mapa-secciones-censales.json':
    'https://resultados-elecciones.rtve.es/datos/congreso/2026/11/mapa/2026-mapa-secciones-censales.json',
  // INE, Atlas de Distribución de Renta de los Hogares (renta media por sección, 2015-2024)
  'ine_adrh_35_las-palmas_renta-media_t31151.csv': 'https://www.ine.es/jaxiT3/files/t/es/csv_bdsc/31151.csv',
  'ine_adrh_38_sc-tenerife_renta-media_t31187.csv': 'https://www.ine.es/jaxiT3/files/t/es/csv_bdsc/31187.csv',
  // INE, contornos de secciones censales (shapefile de toda España, EPSG:25830)
  'ine_seccionado_2023.zip': 'https://www.ine.es/prodyser/cartografia/seccionado_2023.zip',
  'ine_seccionado_2024.zip': 'https://www.ine.es/prodyser/cartografia/seccionado_2024.zip',
  'ine_seccionado_2026.zip': 'https://www.ine.es/prodyser/cartografia/seccionado_2026.zip',
};

const destino = path.join(import.meta.dirname, 'crudo');
await mkdir(destino, { recursive: true });

for (const [nombre, url] of Object.entries(FUENTES)) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'macaronesico (descarga de datos abiertos)' } });
    if (!r.ok) throw new Error(String(r.status));
    await writeFile(path.join(destino, nombre), Buffer.from(await r.arrayBuffer()));
    await appendFile(path.join(destino, 'FUENTES.txt'), `${new Date().toISOString()}\t${nombre}\t${url}\n`);
    console.log(`✓ ${nombre}`);
  } catch (e) {
    console.error(`✗ ${nombre}: ${e.message}`);
    process.exitCode = 1;
  }
}
console.log(`Guardado en ${path.relative(process.cwd(), destino)}`);
