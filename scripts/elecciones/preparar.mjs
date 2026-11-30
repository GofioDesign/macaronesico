#!/usr/bin/env node
/**
 * Prepara los datos del mapa «voto y renta por sección censal en Canarias»:
 * elecciones al Congreso del 23J de 2023 y del 29N de 2026 frente a la renta
 * del INE (Atlas de Distribución de Renta de los Hogares).
 *
 *   node scripts/elecciones/preparar.mjs [carpeta-de-originales]
 *
 * Por defecto lee scripts/elecciones/crudo/ (lo llena descargar.mjs). Escribe:
 *  - src/content/datos/voto-renta-canarias-secciones.yaml  una fila por sección
 *  - src/content/datos/voto-renta-canarias-renta.yaml      resumen por tramos de renta
 *  - src/geo/secciones-canarias-2026.json                  contornos para el mapa
 *
 * Método:
 *  - La base del mapa son las secciones censales del INE de 2026.
 *  - Votos (RTVE, con datos del Ministerio del Interior): solo votos a
 *    candidaturas. Se agrupan en bloques (BLOQUES, abajo) porque las
 *    coaliciones cambian entre 2023 y 2026.
 *  - Cuando una sección de 2026 no existía en 2023 (o en el seccionado de la
 *    renta), se le asigna la sección de entonces que contiene su punto
 *    interior. Su porcentaje es el de esa sección «madre».
 *  - Las secciones que RTVE da para el 29N y que aún no tienen contorno del
 *    INE cuentan en los totales, pero no se dibujan.
 */
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import mapshaper from 'mapshaper';

const RAIZ = path.resolve(import.meta.dirname, '../..');
const CRUDO = path.resolve(process.argv[2] ?? path.join(import.meta.dirname, 'crudo'));
const DATOS = path.join(RAIZ, 'src/content/datos');
const GEO = path.join(RAIZ, 'src/geo');

/* ---------- Bloques y nombres cortos ---------- */

const BLOQUES = {
  izquierda: { nombre: 'Izquierda', detalle: 'PSOE, Sumar y Nueva Canarias', siglas: [/^PSOE$/, /^SUMAR$/, /^NC-bc$/i, /^NC-BC, PODEMOS, IU, SUMAR$/] },
  derecha: { nombre: 'Derecha', detalle: 'PP, VOX y SALF', siglas: [/^PP$/, /^VOX$/, /^SALF$/] },
  cc: { nombre: 'CC', detalle: 'Coalición Canaria (con Primero Canarias en 2026)', siglas: [/CCa/] },
};
const bloqueDe = (s) => Object.keys(BLOQUES).find((b) => BLOQUES[b].siglas.some((r) => r.test(s))) ?? 'otros';
const NOMBRE_CORTO = {
  'NC-BC, PODEMOS, IU, SUMAR': 'Sumar-NC',
  '1.ºCAN-CCa': 'CC',
  'CCa-1ºCAN': 'CC',
  CCa: 'CC',
  SUMAR: 'Sumar',
  'NC-bc': 'NC',
};
const corto = (s) => NOMBRE_CORTO[s] ?? s;

/* ---------- Islas (por coordenadas del punto interior, en grados) ---------- */

function islaDe([lon, lat]) {
  if (lon < -17.8 && lat < 27.9) return 'El Hierro';
  if (lon < -17.6 && lat > 28.4) return 'La Palma';
  if (lon < -17.0) return 'La Gomera';
  if (lon < -16.0) return 'Tenerife';
  if (lon < -15.3) return 'Gran Canaria';
  if (lat < 28.8) return 'Fuerteventura';
  return 'Lanzarote';
}
const ORDEN_ISLAS = ['Lanzarote', 'Fuerteventura', 'Gran Canaria', 'Tenerife', 'La Gomera', 'La Palma', 'El Hierro'];

/* ---------- Lectura de originales ---------- */

const leerJSON = async (f) => JSON.parse(await readFile(path.join(CRUDO, f), 'utf8'));
const archivos = await readdir(CRUDO);
const buscar = (re) => {
  const f = archivos.find((a) => re.test(a));
  if (!f) throw new Error(`No encuentro en ${CRUDO} un archivo que cumpla ${re}`);
  return f;
};
const esCanarias = (cod) => /^3[58]/.test(cod);

async function votos(anio) {
  const d = await leerJSON(buscar(new RegExp(`rtve[-_]${anio}.*\\.json$`)));
  const porSeccion = new Map();
  for (const z of d.mapa.zonas) {
    if (!esCanarias(z.cod)) continue;
    const total = z.lp.reduce((s, p) => s + p.v, 0);
    const b = { izquierda: 0, derecha: 0, cc: 0, otros: 0 };
    const vox = z.lp.filter((p) => p.s === 'VOX').reduce((s, p) => s + p.v, 0);
    for (const p of z.lp) b[bloqueDe(p.s)] += p.v;
    const primero = [...z.lp].sort((a, c) => c.v - a.v)[0];
    porSeccion.set(z.cod, { total, b, vox, primero: corto(primero?.s ?? ''), primeroPct: primero ? primero.v / total : 0 });
  }
  return porSeccion;
}

/** Renta del INE: Map(sección → {indicador → {año → valor}}) */
async function renta() {
  const r = new Map();
  for (const f of archivos.filter((a) => /^ine_adrh_.*renta-media.*\.csv$/.test(a))) {
    const lineas = (await readFile(path.join(CRUDO, f), 'utf8')).replace(/^﻿/, '').split(/\r?\n/).slice(1);
    for (const l of lineas) {
      const [, , sec, ind, anio, valor] = l.split(';');
      if (!sec || !valor || valor === '..' || valor === '.') continue;
      const cod = sec.split(' ')[0];
      if (!r.has(cod)) r.set(cod, {});
      const x = r.get(cod);
      (x[ind] ??= {})[anio] = Number(valor.replace(/\./g, '').replace(',', '.'));
    }
  }
  return r;
}

/**
 * Censo Anual de Población del INE por sección (1 de enero de cada año).
 * Devuelve Map(«sección|año» → indicadores). Si no están los archivos, null.
 */
async function censo() {
  const leer = async (clave) => {
    const d = new Map();
    for (const f of archivos.filter((a) => a.startsWith('ine_censo_secc_') && a.includes(`_${clave}_t`))) {
      const lineas = (await readFile(path.join(CRUDO, f), 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).slice(1);
      for (const l of lineas) {
        const [, , sec, sexo, cat, anio, valor] = l.split(';');
        const limpio = (valor ?? '').replace(/"/g, '').replace(/\./g, '');
        if (!sec || sexo !== 'Total' || !/^\d+$/.test(limpio)) continue;
        const k = `${sec.split(' ')[0]}|${anio}`;
        if (!d.has(k)) d.set(k, {});
        d.get(k)[cat] = Number(limpio);
      }
    }
    return d;
  };
  const [edad, nac, nacim] = await Promise.all([leer('edad-quinquenal'), leer('nacionalidad'), leer('pais-nacimiento')]);
  if (!edad.size) return null;
  const r = new Map();
  for (const [k, e] of edad) {
    const n = nac.get(k);
    const m = nacim.get(k);
    if (!n || !m) continue;
    const desde = (g) => (g === '100 y más años' ? 100 : Number(g.split(' ')[1]));
    const adultos = Object.entries(e).filter(([g]) => /^(De|100)/.test(g) && desde(g) >= 20).reduce((s, [, v]) => s + v, 0);
    r.set(k, {
      poblacion: e['Todas las edades'],
      adultos,
      jovenes: (e['De 20 a 24 años'] ?? 0) + (e['De 25 a 29 años'] ?? 0),
      espanoles: n['Española'] ?? 0,
      extranjeros: n['Extranjera'] ?? 0,
      // Aproximación: nacidos en el extranjero menos población extranjera
      // (no hay cruce de nacionalidad y nacimiento por sección).
      espanolesFuera: Math.max((m['Extranjero'] ?? 0) - (n['Extranjera'] ?? 0), 0),
    });
  }
  return r;
}

async function contornos(anio) {
  const f = archivos.find((a) => a === `secciones-${anio}.geojson`);
  const opciones = 'from=EPSG:25830 EPSG:32628';
  if (f) {
    const o = await mapshaper.applyCommands(`-i entrada.geojson -proj ${opciones} -o salida.json format=geojson`, {
      'entrada.geojson': await readFile(path.join(CRUDO, f), 'utf8'),
    });
    return JSON.parse(o['salida.json']);
  }
  const zip = buscar(new RegExp(`seccionado_${anio}\\.zip$`));
  const o = await mapshaper.applyCommands(
    `-i "${path.join(CRUDO, zip)}" -filter 'CPRO=="35"||CPRO=="38"' -proj ${opciones} -o salida.json format=geojson`,
  );
  return JSON.parse(o['salida.json']);
}

/* ---------- Geometría auxiliar ---------- */

function dentroDeAnillo([x, y], anillo) {
  let dentro = false;
  for (let i = 0, j = anillo.length - 1; i < anillo.length; j = i++) {
    const [xi, yi] = anillo[i];
    const [xj, yj] = anillo[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) dentro = !dentro;
  }
  return dentro;
}
function dentro(punto, geom) {
  const poligonos = geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates;
  return poligonos.some(([ext, ...huecos]) => dentroDeAnillo(punto, ext) && !huecos.some((h) => dentroDeAnillo(punto, h)));
}
const buscarContenedora = (punto, capa) => capa.features.find((f) => dentro(punto, f.geometry))?.properties.CUSEC;

/* ---------- Proceso ---------- */

const [v23, v26, rentas, pob, g23, g24, g26] = await Promise.all([
  votos(2023), votos(2026), renta(), censo(), contornos(2023), contornos(2024), contornos(2026),
]);

// Puntos interiores de 2026, en metros (UTM 28N) y en grados.
const ptsMetros = JSON.parse(
  (await mapshaper.applyCommands('-i e.json -points inner -o s.json format=geojson', { 'e.json': g26 }))['s.json'],
);
const ptsGrados = JSON.parse(
  (await mapshaper.applyCommands('-i e.json -proj from=EPSG:32628 wgs84 -o s.json format=geojson', { 'e.json': ptsMetros }))['s.json'],
);
const punto = new Map(ptsMetros.features.map((f, i) => [f.properties.CUSEC, { m: f.geometry.coordinates, g: ptsGrados.features[i].geometry.coordinates }]));

const codigos23 = new Set(g23.features.map((f) => f.properties.CUSEC));
const codigosRenta = new Set(g24.features.map((f) => f.properties.CUSEC));
const ANIO_RENTA = '2024';
const ANIO_RENTA_ANT = '2023';
const IND_PERSONA = 'Renta neta media por persona';
const IND_HOGAR = 'Renta neta media por hogar';

const pct = (n, d) => (d ? ((100 * n) / d).toFixed(1) : '');
const filas = [];
const avisos = [];
for (const f of g26.features) {
  const cod = f.properties.CUSEC;
  const p = punto.get(cod);
  const isla = islaDe(p.g);
  const cod23 = codigos23.has(cod) ? cod : buscarContenedora(p.m, g23);
  const codR = codigosRenta.has(cod) && rentas.has(cod) ? cod : buscarContenedora(p.m, g24);
  const a = v23.get(cod23);
  const b = v26.get(cod);
  if (!a || !b) avisos.push(`${cod}: sin votos ${!a ? '2023' : '2026'}`);
  const r = rentas.get(codR) ?? {};
  filas.push({
    Sección: cod,
    Municipio: f.properties.NMUN.replace(/^(.*), (La|Las|El|Los)$/, '$2 $1'),
    Isla: isla,
    Provincia: cod.startsWith('35') ? 'Las Palmas' : 'Santa Cruz de Tenerife',
    'Votos 2023': a?.total ?? '',
    'Votos 2026': b?.total ?? '',
    'Izquierda 2023 (%)': a ? pct(a.b.izquierda, a.total) : '',
    'Derecha 2023 (%)': a ? pct(a.b.derecha, a.total) : '',
    'CC 2023 (%)': a ? pct(a.b.cc, a.total) : '',
    'Izquierda 2026 (%)': b ? pct(b.b.izquierda, b.total) : '',
    'Derecha 2026 (%)': b ? pct(b.b.derecha, b.total) : '',
    'CC 2026 (%)': b ? pct(b.b.cc, b.total) : '',
    'VOX 2023 (%)': a ? pct(a.vox, a.total) : '',
    'VOX 2026 (%)': b ? pct(b.vox, b.total) : '',
    'Cambio derecha (puntos)': a && b ? ((100 * b.b.derecha) / b.total - (100 * a.b.derecha) / a.total).toFixed(1) : '',
    'Más votado 2023': a?.primero ?? '',
    'Más votado 2026': b?.primero ?? '',
    [`Renta por persona ${ANIO_RENTA} (€)`]: r[IND_PERSONA]?.[ANIO_RENTA] ?? '',
    [`Renta por persona ${ANIO_RENTA_ANT} (€)`]: r[IND_PERSONA]?.[ANIO_RENTA_ANT] ?? '',
    [`Renta por hogar ${ANIO_RENTA} (€)`]: r[IND_HOGAR]?.[ANIO_RENTA] ?? '',
    'Sección 2023 usada': cod23 === cod ? '' : cod23 ?? '',
    _cod23: cod23,
    'Sección de renta usada': codR === cod ? '' : codR ?? '',
  });
}
/* ---------- Aumento de votos a candidaturas, 2023 → 2026 ----------
 * Se compara sobre la geografía de 2023: los votos de 2026 se suman en la
 * sección de 2023 a la que pertenece cada sección nueva. Las secciones del 29N
 * sin contorno no se pueden situar dentro de su distrito; en esos distritos
 * se compara el distrito entero y se da a cada sección el dato del distrito. */

const distritosSinContorno = new Set([...v26.keys()].filter((c) => !punto.has(c)).map((c) => c.slice(0, 7)));
const unidadDe = (f) => (distritosSinContorno.has(f.Sección.slice(0, 7)) ? `D${f.Sección.slice(0, 7)}` : f._cod23);
const unidades = new Map();
for (const f of filas) {
  const u = unidadDe(f);
  if (!unidades.has(u)) unidades.set(u, { s23: new Set(), v26: 0 });
  const x = unidades.get(u);
  if (f._cod23) x.s23.add(f._cod23);
  x.v26 += v26.get(f.Sección)?.total ?? 0;
}
for (const c of [...v26.keys()].filter((c) => !punto.has(c))) unidades.get(`D${c.slice(0, 7)}`).v26 += v26.get(c).total;
for (const f of filas) {
  const x = unidades.get(unidadDe(f));
  const t23 = [...x.s23].reduce((s, c) => s + (v23.get(c)?.total ?? 0), 0);
  f['Aumento de votos (%)'] = t23 ? ((100 * (x.v26 - t23)) / t23).toFixed(1) : '';
  f['Aumento calculado por'] = unidadDe(f).startsWith('D') ? 'distrito' : x.s23.size && filas.filter((g) => unidadDe(g) === unidadDe(f)).length > 1 ? 'sección de 2023' : '';
}
console.log(`Aumento de votos: ${filas.filter((f) => f['Aumento calculado por'] === 'distrito').length} secciones con dato de distrito, ${filas.filter((f) => f['Aumento calculado por'] === 'sección de 2023').length} agrupadas en su sección de 2023.`);
// Población (Censo Anual del INE, 1 de enero de 2023 y de 2026)
if (pob) {
  const sumaPob = (cods, anio, campo) => cods.reduce((s, c) => s + (pob.get(`${c}|${anio}`)?.[campo] ?? 0), 0);
  for (const f of filas) {
    const p26 = pob.get(`${f.Sección}|2026`);
    const p23 = pob.get(`${f._cod23}|2023`);
    f['Jóvenes de 20 a 29 años 2026 (% de 20 y más)'] = p26?.adultos ? ((100 * p26.jovenes) / p26.adultos).toFixed(1) : '';
    f['Españoles nacidos fuera 2026 (% de españoles)'] = p26?.espanoles ? ((100 * p26.espanolesFuera) / p26.espanoles).toFixed(1) : '';
    f['Españoles nacidos fuera 2023 (% de españoles)'] = p23?.espanoles ? ((100 * p23.espanolesFuera) / p23.espanoles).toFixed(1) : '';
    // Aumento de la población española, sobre la misma unidad que el de votos
    const u = unidades.get(unidadDe(f));
    const hijas = filas.filter((g) => unidadDe(g) === unidadDe(f)).map((g) => g.Sección);
    const e23 = sumaPob([...u.s23], '2023', 'espanoles');
    const e26 = sumaPob(hijas, '2026', 'espanoles');
    f['Aumento de población española (%)'] = e23 && e26 ? ((100 * (e26 - e23)) / e23).toFixed(1) : '';
  }
  const tot = (anio, campo) => [...pob.entries()].filter(([k]) => k.endsWith(`|${anio}`)).reduce((s, [, v]) => s + v[campo], 0);
  for (const a of ['2023', '2026'])
    console.log(`Censo ${a}: ${tot(a, 'espanoles')} españoles, ${tot(a, 'espanolesFuera')} nacidos fuera (aprox.), ${tot(a, 'jovenes')} de 20 a 29 años de ${tot(a, 'adultos')} de 20 y más.`);
}
for (const f of filas) delete f._cod23;

filas.sort((x, y) => ORDEN_ISLAS.indexOf(x.Isla) - ORDEN_ISLAS.indexOf(y.Isla) || x.Sección.localeCompare(y.Sección));

/* ---------- Totales y comprobaciones ---------- */

const suma = (m, fn) => [...m.values()].reduce((s, x) => s + fn(x), 0);
const sinContorno = [...v26.keys()].filter((c) => !punto.has(c));
const totales = {};
for (const [anio, m] of [['2023', v23], ['2026', v26]]) {
  const t = suma(m, (x) => x.total);
  totales[anio] = Object.fromEntries(
    ['izquierda', 'derecha', 'cc', 'otros'].map((b) => [b, ((100 * suma(m, (x) => x.b[b])) / t).toFixed(1)]),
  );
  totales[anio].votos = t;
  totales[anio].vox = ((100 * suma(m, (x) => x.vox)) / t).toFixed(1);
}
console.log('Totales de Canarias (votos a candidaturas):', totales);
console.log(`Secciones en el mapa: ${filas.length}. Del 29N sin contorno del INE: ${sinContorno.length} (${suma(new Map(sinContorno.map((c) => [c, v26.get(c)])), (x) => x.total)} votos).`);
console.log(`Asignadas por punto interior: 2023 ${filas.filter((f) => f['Sección 2023 usada']).length}, renta ${filas.filter((f) => f['Sección de renta usada']).length}.`);
console.log(`Sin renta: ${filas.filter((f) => f[`Renta por persona ${ANIO_RENTA} (€)`] === '').length}.`);
if (avisos.length) console.log('Avisos:', avisos);

/* ---------- Resumen por tramos de renta (quintos de secciones, por provincia) ----------
 * Por provincia porque en 2023 VOX no presentó candidatura al Congreso en
 * Santa Cruz de Tenerife: mezclar las dos provincias confundiría renta y
 * oferta electoral. */

const quintiles = [];
const NOMBRES_TRAMO = ['20 % más pobre', 'Segundo 20 %', '20 % central', 'Cuarto 20 %', '20 % más rico'];
const RENTA = `Renta por persona ${ANIO_RENTA} (€)`;
for (const prov of ['Las Palmas', 'Santa Cruz de Tenerife']) {
  const conTodo = filas
    .filter((f) => f.Provincia === prov && f[RENTA] !== '' && f['Votos 2023'] !== '' && f['Votos 2026'] !== '')
    .sort((x, y) => x[RENTA] - y[RENTA]);
  for (let q = 0; q < 5; q++) {
    const grupo = conTodo.slice(Math.floor((q * conTodo.length) / 5), Math.floor(((q + 1) * conTodo.length) / 5));
    const tot = (anio) => grupo.reduce((s, f) => s + f[`Votos ${anio}`], 0);
    const p = (anio, clave) =>
      ((100 * grupo.reduce((s, f) => s + (f[`Votos ${anio}`] * Number(f[`${clave} ${anio} (%)`])) / 100, 0)) / tot(anio)).toFixed(1);
    quintiles.push({
      Tramo: `${prov === 'Las Palmas' ? 'Las Palmas' : 'S/C de Tenerife'}: ${NOMBRES_TRAMO[q]}`,
      Provincia: prov,
      'Renta desde (€)': grupo[0][RENTA],
      'Renta hasta (€)': grupo.at(-1)[RENTA],
      'Derecha 2023 (%)': p('2023', 'Derecha'),
      'Derecha 2026 (%)': p('2026', 'Derecha'),
      'VOX 2023 (%)': p('2023', 'VOX'),
      'VOX 2026 (%)': p('2026', 'VOX'),
      'Izquierda 2023 (%)': p('2023', 'Izquierda'),
      'Izquierda 2026 (%)': p('2026', 'Izquierda'),
      'CC 2023 (%)': p('2023', 'CC'),
      'CC 2026 (%)': p('2026', 'CC'),
      // Media ponderada por votos de 2023 del aumento de cada sección (o de su distrito)
      'Aumento de votos (%)': (
        grupo.reduce((s, f) => s + f['Votos 2023'] * Number(f['Aumento de votos (%)']), 0) / grupo.reduce((s, f) => s + f['Votos 2023'], 0)
      ).toFixed(1),
      Secciones: grupo.length,
    });
  }
}
console.table(quintiles);

/* ---------- Resumen por tramos de aumento de votos (quintos, por provincia) ---------- */

const porAumento = [];
if (pob) {
  const NOMBRES = ['20 % con menos aumento', 'Segundo 20 %', '20 % central', 'Cuarto 20 %', '20 % con más aumento'];
  const media = (grupo, col, peso) => {
    const g = grupo.filter((f) => f[col] !== '');
    return (g.reduce((s, f) => s + Number(f[col]) * peso(f), 0) / g.reduce((s, f) => s + peso(f), 0)).toFixed(1);
  };
  for (const prov of ['Las Palmas', 'Santa Cruz de Tenerife']) {
    const orden = filas
      .filter((f) => f.Provincia === prov && f['Aumento de votos (%)'] !== '' && f['Votos 2023'] !== '' && f['Votos 2026'] !== '')
      .sort((x, y) => x['Aumento de votos (%)'] - y['Aumento de votos (%)']);
    for (let q = 0; q < 5; q++) {
      const g = orden.slice(Math.floor((q * orden.length) / 5), Math.floor(((q + 1) * orden.length) / 5));
      const v23 = (f) => f['Votos 2023'];
      const v26 = (f) => f['Votos 2026'];
      porAumento.push({
        Tramo: `${prov === 'Las Palmas' ? 'Las Palmas' : 'S/C de Tenerife'}: ${NOMBRES[q]}`,
        Provincia: prov,
        'Aumento de votos (%)': media(g, 'Aumento de votos (%)', v23),
        'Aumento de población española (%)': media(g, 'Aumento de población española (%)', v23),
        'Derecha 2023 (%)': media(g, 'Derecha 2023 (%)', v23),
        'Derecha 2026 (%)': media(g, 'Derecha 2026 (%)', v26),
        'VOX 2026 (%)': media(g, 'VOX 2026 (%)', v26),
        'Jóvenes de 20 a 29 años 2026 (% de 20 y más)': media(g, 'Jóvenes de 20 a 29 años 2026 (% de 20 y más)', v26),
        'Españoles nacidos fuera 2026 (% de españoles)': media(g, 'Españoles nacidos fuera 2026 (% de españoles)', v26),
        Secciones: g.length,
      });
    }
  }
  console.table(porAumento);
}

/* ---------- Adquisiciones de nacionalidad (INE, solo por provincia) ---------- */

const adquisiciones = [];
const fAdq = archivos.find((a) => /^ine_eaner_.*modo-adquisicion.*\.csv$/.test(a));
if (fAdq) {
  const vistos = new Map();
  for (const l of (await readFile(path.join(CRUDO, fAdq), 'utf8')).replace(/^\uFEFF/, '').split(/\r?\n/).slice(1)) {
    const [sexo, modo, prov, anio, valor] = l.split(';');
    if (sexo !== 'Total' || modo !== 'Total' || !prov) continue;
    vistos.set(`${anio}|${prov.slice(0, 2)}`, Number((valor ?? '').replace(/\./g, '')));
  }
  const anios = [...new Set([...vistos.keys()].map((k) => k.split('|')[0]))].sort().slice(-5);
  for (const a of anios) {
    const lp = vistos.get(`${a}|35`) ?? 0;
    const tf = vistos.get(`${a}|38`) ?? 0;
    adquisiciones.push({ Año: a, 'Las Palmas': lp, 'Santa Cruz de Tenerife': tf, Canarias: lp + tf });
  }
  console.table(adquisiciones);
}

/* ---------- Escritura ---------- */

const celda = (v) => {
  const t = String(v ?? '');
  return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
};
const aCSV = (filas) => [Object.keys(filas[0]).join(','), ...filas.map((f) => Object.values(f).map(celda).join(','))].join('\n');
const sangrar = (t) => t.split('\n').map((l) => `  ${l}`).join('\n');
const hoy = new Date().toISOString().slice(0, 10);

const NOTA_BLOQUES = Object.values(BLOQUES).map((b) => `${b.nombre}: ${b.detalle}`).join('. ');
await writeFile(
  path.join(DATOS, 'voto-renta-canarias-secciones.yaml'),
  `titulo: 'Voto al Congreso (23J 2023 y 29N 2026) y renta por sección censal en Canarias'
descripcion: >-
  Una fila por sección censal de Canarias (seccionado del INE de 2026): voto
  por bloques en las elecciones generales de 2023 y 2026 y renta neta media
  del INE de ${ANIO_RENTA_ANT} y ${ANIO_RENTA}.
fuente: Ministerio del Interior (resultados difundidos por RTVE) e INE (Atlas de Distribución de Renta de los Hogares)
url: https://www.ine.es/jaxiT3/Tabla.htm?t=31151
fecha: ${hoy}
licencia: Datos de Interior, RTVE e INE; elaboración de macaronesico (CC BY 4.0)
notas: >-
  Porcentajes sobre votos a candidaturas (sin blanco ni nulo, que RTVE no da
  por sección). ${NOTA_BLOQUES}. Los datos del 29N son del escrutinio
  provisional. Si una sección de 2026 no existía en 2023 o en el seccionado de
  la renta, se usa la sección que contiene su punto interior (columnas
  «Sección 2023 usada» y «Sección de renta usada»). ${sinContorno.length}
  secciones del 29N aún no tienen contorno publicado por el INE y no figuran
  aquí. Islas asignadas por la posición de cada sección.
csv: |
${sangrar(aCSV(filas))}
`,
);

await writeFile(
  path.join(DATOS, 'voto-renta-canarias-renta.yaml'),
  `titulo: 'Voto por bloques según la renta de la sección en Canarias (2023 y 2026)'
descripcion: >-
  Las secciones censales de cada provincia canaria ordenadas por renta neta
  media por persona (INE, ${ANIO_RENTA}) y divididas en cinco grupos con el
  mismo número de secciones. Porcentaje de voto a cada bloque en cada grupo.
fuente: Ministerio del Interior (resultados difundidos por RTVE) e INE (ADRH)
url: https://www.ine.es/jaxiT3/Tabla.htm?t=31151
fecha: ${hoy}
licencia: Datos de Interior, RTVE e INE; elaboración de macaronesico (CC BY 4.0)
notas: >-
  Votos a candidaturas sumados dentro de cada grupo. ${NOTA_BLOQUES}. Se
  separan las provincias porque en 2023 VOX no presentó candidatura al
  Congreso en Santa Cruz de Tenerife. Quedan fuera las secciones sin dato de
  renta. El 29N, escrutinio provisional.
csv: |
${sangrar(aCSV(quintiles))}
`,
);

/* ---------- Contornos simplificados para el mapa ---------- */

const simpl = JSON.parse(
  (
    await mapshaper.applyCommands('-i e.json -simplify 2.5% keep-shapes -filter-fields CUSEC -o s.json format=geojson precision=1', {
      'e.json': g26,
    })
  )['s.json'],
);
// Unidad: 10 m. Origen arriba a la izquierda, y hacia abajo (como en SVG).
const UNIDAD = 10;
let xmin = Infinity, ymax = -Infinity, xmax = -Infinity, ymin = Infinity;
for (const f of simpl.features)
  for (const pol of f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)
    for (const [x, y] of pol[0]) {
      xmin = Math.min(xmin, x); xmax = Math.max(xmax, x); ymin = Math.min(ymin, y); ymax = Math.max(ymax, y);
    }
const px = ([x, y]) => [Math.round((x - xmin) / UNIDAD), Math.round((ymax - y) / UNIDAD)];
function trazado(geom) {
  let d = '';
  for (const pol of geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates)
    for (const anillo of pol) {
      const pts = anillo.map(px).filter((p, i, a) => i === 0 || p[0] !== a[i - 1][0] || p[1] !== a[i - 1][1]);
      if (pts.length < 3) continue;
      let [ax, ay] = pts[0];
      d += `M${ax} ${ay}l`;
      d += pts.slice(1, -1).map(([x, y]) => { const s = `${x - ax} ${y - ay}`; ax = x; ay = y; return s; }).join(' ').replace(/ -/g, '-');
      d += 'z';
    }
  return d;
}
const islaDeSeccion = new Map(filas.map((f) => [f.Sección, f.Isla]));
const marco = (isla) => {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const f of simpl.features.filter((f) => islaDeSeccion.get(f.properties.CUSEC) === isla))
    for (const pol of f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)
      for (const c of pol[0]) {
        const [x, y] = px(c);
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
  return [x0, y0, x1 - x0, y1 - y0];
};
// Vistas de ciudad (grados: oeste, sur, este, norte), además de cada isla.
const CIUDADES = {
  'Las Palmas de GC': [-15.52, 28.06, -15.39, 28.185],
  'Santa Cruz y La Laguna': [-16.34, 28.43, -16.2, 28.52],
};
const esquinas = JSON.parse(
  (
    await mapshaper.applyCommands('-i e.json -proj from=wgs84 EPSG:32628 -o s.json format=geojson', {
      'e.json': {
        type: 'FeatureCollection',
        features: Object.values(CIUDADES).flatMap(([o, s, e, n]) => [
          { type: 'Feature', properties: { n: 1 }, geometry: { type: 'Point', coordinates: [o, n] } },
          { type: 'Feature', properties: { n: 1 }, geometry: { type: 'Point', coordinates: [e, s] } },
        ]),
      },
    })
  )['s.json'],
).features.map((f) => px(f.geometry.coordinates));
const geo = {
  descripcion: `Secciones censales de Canarias (INE ${2026}), simplificadas. UTM 28N, unidad ${UNIDAD} m, eje y hacia abajo. Generado por scripts/elecciones/preparar.mjs el ${hoy}.`,
  ancho: Math.round((xmax - xmin) / UNIDAD),
  alto: Math.round((ymax - ymin) / UNIDAD),
  zonas: {
    ...Object.fromEntries(ORDEN_ISLAS.map((i) => [i, marco(i)])),
    ...Object.fromEntries(
      Object.keys(CIUDADES).map((c, i) => {
        const [[x0, y0], [x1, y1]] = [esquinas[2 * i], esquinas[2 * i + 1]];
        return [c, [x0, y0, x1 - x0, y1 - y0]];
      }),
    ),
  },
  secciones: Object.fromEntries(simpl.features.map((f) => [f.properties.CUSEC, trazado(f.geometry)])),
};
await mkdir(GEO, { recursive: true });
await writeFile(path.join(GEO, 'secciones-canarias-2026.json'), JSON.stringify(geo));
console.log(`Contornos: ${(JSON.stringify(geo).length / 1024).toFixed(0)} KB`);

if (porAumento.length)
  await writeFile(
    path.join(DATOS, 'voto-renta-canarias-aumento.yaml'),
    `titulo: 'Aumento de votos, población y voto por secciones en Canarias (2023 y 2026)'
descripcion: >-
  Las secciones censales de cada provincia ordenadas por cuánto aumentaron
  los votos a candidaturas entre el 23J de 2023 y el 29N de 2026, en cinco
  grupos con el mismo número de secciones.
fuente: Ministerio del Interior (resultados difundidos por RTVE) e INE (Censo Anual de Población)
url: https://www.ine.es/jaxiT3/Tabla.htm?t=69237
fecha: ${hoy}
licencia: Datos de Interior, RTVE e INE; elaboración de macaronesico (CC BY 4.0)
notas: >-
  Medias de las secciones de cada grupo ponderadas por votos. Población a 1 de
  enero de 2023 y de 2026 (Censo Anual de Población; 2026, provisional).
  «Españoles nacidos fuera» es una aproximación: población nacida en el
  extranjero menos población extranjera. ${NOTA_BLOQUES}. El 29N, escrutinio
  provisional.
csv: |
${sangrar(aCSV(porAumento))}
`,
  );

if (adquisiciones.length)
  await writeFile(
    path.join(DATOS, 'nacionalidad-adquisiciones-canarias.yaml'),
    `titulo: 'Adquisiciones de nacionalidad española de residentes en Canarias'
descripcion: >-
  Personas residentes en cada provincia canaria que obtuvieron la nacionalidad
  española cada año. El INE no publica este dato por municipio ni por sección.
fuente: INE, Estadística de Adquisiciones de Nacionalidad Española de Residentes
url: https://www.ine.es/jaxiT3/Tabla.htm?t=17558
fecha: ${hoy}
licencia: Datos del INE; elaboración de macaronesico (CC BY 4.0)
notas: >-
  Todas las vías de adquisición (residencia, opción, carta de naturaleza y
  otras).
csv: |
${sangrar(aCSV(adquisiciones))}
`,
  );
