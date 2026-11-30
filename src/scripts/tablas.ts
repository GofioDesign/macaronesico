/**
 * Tablas ordenables y filtrables (mejora progresiva).
 *
 * - Bloque TablaDatos (`[data-tabla-ordenable]`): ya trae botones en la
 *   cabecera y el valor bruto de cada celda en `data-v`.
 * - Tablas de Markdown dentro de `.prosa`: se envuelven y se les añaden los
 *   botones aquí; el valor se lee del texto («13,4 % del PIB» → 13.4).
 *
 * Sin JavaScript las tablas se leen igual; solo falta ordenar y filtrar.
 */

const MIN_FILAS_ORDENAR = 3;
const MIN_FILAS_FILTRO = 8;

/** Número a partir de un texto con formato español, o null si no lo es. */
function numeroDeTexto(t: string): number | null {
  const m = t
    .replace(/−/g, '-')
    .replace(/\s/g, '')
    .match(/^[+-]?[\d.]*\d(,\d+)?/);
  if (!m) return null;
  // Si lo que sigue al número son letras (p. ej. «2a fase»), no es un número.
  const resto = t.replace(/\s/g, '').slice(m[0].length);
  if (resto && !/^(%|€|‰|pp|p\.?p\.?|puntos?|del|de|millones|mill\.?|M€|hab)/i.test(resto)) return null;
  const n = Number(m[0].replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function valorCelda(celda: HTMLTableCellElement | undefined): string {
  if (!celda) return '';
  return celda.dataset.v ?? celda.textContent?.trim() ?? '';
}

function normalizar(t: string): string {
  return t
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

function esColumnaNumerica(filas: HTMLTableRowElement[], i: number, conDataV: boolean): boolean {
  const valores = filas.map((f) => valorCelda(f.cells[i])).filter((v) => v !== '');
  if (!valores.length) return false;
  return valores.every((v) => (conDataV ? !Number.isNaN(Number(v)) : numeroDeTexto(v) !== null));
}

function ordenar(tabla: HTMLTableElement, i: number, numerica: boolean, asc: boolean, conDataV: boolean) {
  const cuerpo = tabla.tBodies[0];
  const filas = Array.from(cuerpo.rows);
  const num = (v: string) => (conDataV ? Number(v) : (numeroDeTexto(v) ?? NaN));
  filas.sort((a, b) => {
    const x = valorCelda(a.cells[i]);
    const y = valorCelda(b.cells[i]);
    // Las celdas vacías van siempre al final.
    if (x === '' || y === '') return x === y ? 0 : x === '' ? 1 : -1;
    const r = numerica ? num(x) - num(y) : x.localeCompare(y, 'es', { numeric: true });
    return asc ? r : -r;
  });
  cuerpo.append(...filas);
}

/** Convierte las cabeceras de una tabla de Markdown en botones de ordenar. */
function prepararCabeceras(tabla: HTMLTableElement) {
  const filas = Array.from(tabla.tBodies[0].rows);
  Array.from(tabla.tHead?.rows[0].cells ?? []).forEach((th, i) => {
    th.setAttribute('scope', 'col');
    const numerica = esColumnaNumerica(filas, i, false);
    if (numerica) th.classList.add('num');
    const boton = document.createElement('button');
    boton.type = 'button';
    boton.dataset.tipo = numerica ? 'num' : 'texto';
    boton.append(...Array.from(th.childNodes));
    const flecha = document.createElement('span');
    flecha.className = 'flecha';
    flecha.setAttribute('aria-hidden', 'true');
    boton.append(flecha);
    th.append(boton);
    if (numerica) filas.forEach((f) => f.cells[i]?.classList.add('num'));
  });
}

function activarOrden(tabla: HTMLTableElement, conDataV: boolean) {
  const cabeceras = Array.from(tabla.tHead?.rows[0].cells ?? []);
  cabeceras.forEach((th, i) => {
    const boton = th.querySelector('button');
    boton?.addEventListener('click', () => {
      const numerica = boton.dataset.tipo === 'num';
      const actual = th.getAttribute('aria-sort');
      // Primera pulsación: números de mayor a menor, textos de la A a la Z.
      const asc = actual ? actual === 'descending' : !numerica;
      cabeceras.forEach((x) => x.removeAttribute('aria-sort'));
      th.setAttribute('aria-sort', asc ? 'ascending' : 'descending');
      ordenar(tabla, i, numerica, asc, conDataV);
    });
  });
}

let contador = 0;

function activarFiltro(tabla: HTMLTableElement, antesDe: HTMLElement) {
  const filas = Array.from(tabla.tBodies[0].rows);
  if (filas.length < MIN_FILAS_FILTRO) return;
  const id = `filtro-tabla-${++contador}`;

  const caja = document.createElement('div');
  caja.className = 'filtro-tabla';
  caja.innerHTML = `<label for="${id}">Filtrar filas</label>
    <input id="${id}" type="search" autocomplete="off" spellcheck="false" placeholder="Escribe para buscar…">
    <output aria-live="polite"></output>`;
  const entrada = caja.querySelector('input')!;
  const salida = caja.querySelector('output')!;
  const textos = filas.map((f) => normalizar(f.textContent ?? ''));

  const sinResultados = document.createElement('tr');
  sinResultados.className = 'sin-resultados';
  sinResultados.hidden = true;
  sinResultados.innerHTML = `<td colspan="${tabla.tHead?.rows[0].cells.length ?? 1}">Ninguna fila coincide.</td>`;
  tabla.tBodies[0].after(Object.assign(document.createElement('tbody'), { className: 'cuerpo-vacio' }));
  tabla.tBodies[1].append(sinResultados);

  entrada.addEventListener('input', () => {
    const terminos = normalizar(entrada.value).split(/\s+/).filter(Boolean);
    let visibles = 0;
    filas.forEach((f, i) => {
      const ok = terminos.every((t) => textos[i].includes(t));
      f.hidden = !ok;
      if (ok) visibles++;
    });
    sinResultados.hidden = visibles > 0;
    salida.textContent = terminos.length ? `${visibles} de ${filas.length} filas` : '';
  });

  antesDe.before(caja);
}

export function iniciarTablas() {
  // Bloque TablaDatos.
  document.querySelectorAll<HTMLElement>('[data-tabla-ordenable]:not([data-lista])').forEach((figura) => {
    figura.dataset.lista = '';
    const tabla = figura.querySelector('table');
    if (!tabla?.tBodies[0]) return;
    activarOrden(tabla, true);
    activarFiltro(tabla, figura.querySelector('.desplazable') ?? tabla);
  });

  // Tablas de Markdown dentro del texto del artículo.
  document.querySelectorAll<HTMLTableElement>('.prosa table').forEach((tabla) => {
    if (tabla.closest('[data-tabla-ordenable], .tabla-md') || !tabla.tHead || !tabla.tBodies[0]) return;
    const envoltorio = document.createElement('div');
    envoltorio.className = 'tabla-md';
    const desplazable = document.createElement('div');
    desplazable.className = 'desplazable';
    tabla.before(envoltorio);
    envoltorio.append(desplazable);
    desplazable.append(tabla);
    if (tabla.tBodies[0].rows.length < MIN_FILAS_ORDENAR) return;
    tabla.classList.add('ordenable');
    prepararCabeceras(tabla);
    activarOrden(tabla, false);
    activarFiltro(tabla, desplazable);
  });
}
