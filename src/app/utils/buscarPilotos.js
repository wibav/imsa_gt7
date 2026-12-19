/**
 * Búsqueda de nombres en /pilotsAdmin. Módulo puro: sin React ni Firebase.
 */
import { claveNombre } from './nombresPiloto.js';

/**
 * Texto para comparar al buscar: sin mayúsculas, tildes ni separadores.
 * «ltr urzais», «LTR_uRzAis» y «ltr-urzais» son la misma búsqueda.
 */
export const textoBusqueda = (s) => String(s ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

/** ¿El nombre contiene lo buscado? Una búsqueda vacía o de solo signos acepta todo. */
export const coincide = (nombre, busqueda) => textoBusqueda(nombre).includes(textoBusqueda(busqueda));

const nombresDe = (ident) => [ident.canonical, ...(ident.aliases || [])];

/** nombre (sin mayúsculas) → fusión a la que pertenece. */
export function indiceDeFusiones(identities = []) {
    const indice = new Map();
    identities.forEach(i => nombresDe(i).forEach(n => indice.set(claveNombre(n), i)));
    return indice;
}

/**
 * Fusiones que contienen lo buscado en el nombre visible o en cualquier
 * alias. Primero las que coinciden en el nombre visible.
 *
 * @param {'nombre'|'reciente'|'apariciones'} orden
 */
export function filtrarFusiones(identities = [], busqueda = '', orden = 'nombre', apariciones = {}) {
    const peso = (i) => nombresDe(i).reduce((a, n) => a + (apariciones[n] || 0), 0);
    const porNombre = (a, b) => a.canonical.localeCompare(b.canonical, 'es', { sensitivity: 'base' });
    const comparar = {
        nombre: porNombre,
        reciente: (a, b) => String(b.mergedAt || '').localeCompare(String(a.mergedAt || '')) || porNombre(a, b),
        apariciones: (a, b) => peso(b) - peso(a) || porNombre(a, b),
    }[orden] || porNombre;
    const hay = !!textoBusqueda(busqueda);
    return identities
        .filter(i => nombresDe(i).some(n => coincide(n, busqueda)))
        .sort((a, b) => (hay ? coincide(b.canonical, busqueda) - coincide(a.canonical, busqueda) : 0) || comparar(a, b));
}
