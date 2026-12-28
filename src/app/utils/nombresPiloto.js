/**
 * Nombres de piloto sin distinguir mayúsculas.
 *
 * Un mismo piloto aparece con distintas mayúsculas según dónde se guardó su
 * nombre: la inscripción («LTR_Urzais»), la sala («LoKo_Urzais»), las
 * capturas de resultados, la fusión de identidades («LTR_uRzAis»)… En los
 * datos de noviembre de 2026 había 38 nombres así. Los mapas de alias se
 * consultaban con el nombre exacto, y el piloto desaparecía de la
 * clasificación de su sala o salía partido en dos.
 *
 * Módulo puro: sin React ni Firebase.
 */

/** Clave de comparación de un nombre: sin espacios sobrantes y en minúsculas. */
export const claveNombre = (n) => String(n ?? '').trim().toLowerCase();

/**
 * Clave para detectar inscripciones repetidas: además ignora tildes y
 * espacios («Macías» y «Macias» se inscribieron como dos pilotos). Los guiones
 * cuentan: en un ID de PSN distinguen a dos personas.
 */
export const claveInscripcion = (n) => claveNombre(n).normalize('NFD').replace(/[\u0300-\u036f\s]/g, '');

/**
 * Busca, entre las inscripciones que ya hay, una que sea del mismo piloto.
 *
 * Cruza los nombres entre sí: el GT7 ID nuevo puede ser el PSN de la
 * inscripción anterior, o un nombre ya fusionado con ella («el_nenuco_84» se
 * inscribió de nuevo siendo el PSN del veterano «Ltr_nenuco84»).
 *
 * @param {Array<Object>} inscripciones - Individuales o de equipo (`drivers`)
 * @param {{gt7Id?: string, psnId?: string}} piloto
 * @param {Array<Object>} [identidades] - Fusiones ({ canonical, aliases, psnId })
 * @returns {Object|undefined} La inscripción repetida
 */
export function buscarInscripcionRepetida(inscripciones = [], piloto = {}, identidades = []) {
    const claves = (nombres) => nombres.map(claveInscripcion).filter(Boolean);
    const buscados = new Set(claves([piloto.gt7Id, piloto.psnId]));
    // Los nombres de sus fusiones, sin encadenar unas con otras
    const fusionados = identidades
        .map(i => claves([i.canonical, i.psnId, ...(i.aliases || [])]))
        .filter(nombres => nombres.some(n => buscados.has(n)));
    fusionados.flat().forEach(n => buscados.add(n));
    return inscripciones.find(r => (r.drivers?.length ? r.drivers : [r])
        .some(p => claves([p.gt7Id, p.psnId, p.name]).some(n => buscados.has(n))));
}

/**
 * Envuelve un mapa { nombre: valor } para que `mapa[nombre]` encuentre la
 * entrada aunque las mayúsculas no coincidan. Las coincidencias exactas
 * mandan; las claves, `Object.keys`, el spread y `in` se comportan igual que
 * en el objeto original, así que los que ya lo usaban no notan la diferencia.
 *
 * @param {Object} mapa
 * @param {Object} [extra] - Entradas que solo se usan en la búsqueda sin
 *        mayúsculas (p. ej. cada nombre canónico apuntando a sí mismo)
 * @returns {Object}
 */
export function mapaSinMayusculas(mapa = {}, extra = {}) {
    const indice = {};
    Object.entries(mapa).forEach(([k, v]) => {
        const c = claveNombre(k);
        if (c && !(c in indice)) indice[c] = v;
    });
    Object.entries(extra).forEach(([k, v]) => {
        const c = claveNombre(k);
        if (c && !(c in indice)) indice[c] = v;
    });
    return new Proxy(mapa, {
        get(objeto, clave, receptor) {
            if (typeof clave !== 'string' || clave in objeto) return Reflect.get(objeto, clave, receptor);
            return indice[claveNombre(clave)];
        },
    });
}
