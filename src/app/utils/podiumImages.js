/**
 * Imágenes de campeones (pestaña «Imágenes» del campeonato).
 *
 * Cuando una sala corre todas sus carreras, el administrador elige entre
 * generar la imagen de sus tres primeros con IA (función
 * generar_imagen_podio en functions-node) o subir una propia. Cada imagen
 * vive en championships/{id}/podiumImages/{clave}, donde la clave es el id
 * de la sala o CLAVE_GENERAL si el campeonato no tiene salas.
 *
 * El podio se guarda en el documento al pedir la imagen: la clasificación
 * de una sala cambia cuando la rotación mueve a sus pilotos, y la imagen
 * tiene que retratar a quienes ganaron.
 *
 * La parte pública solo muestra y descarga las imágenes; generar, subir o
 * quitar se hace desde el panel de administración.
 *
 * Módulo puro: sin React ni Firebase.
 */
import { claveNombre } from './nombresPiloto.js';
import { clasificacionesPorDivision, resolverClaveClasificacion } from './divisionRotation.js';
import { applyDeclarations, flattenRegistrations, CATEGORY_TO_CAR_CLASS } from './carUsageCalculator.js';

export const CLAVE_GENERAL = 'general';

/** Estados del documento */
export const ESTADO_IMAGEN = {
    GENERANDO: 'generando',
    LISTA: 'lista',
    ERROR: 'error',
};

const cuenta = (t) => t?.status !== 'cancelled';
const tienePosiciones = (bloque) => Object.keys(bloque?.racePositions || {}).length > 0;

/**
 * Salas que ya corrieron todas sus carreras. Sin salas, el campeonato entero
 * cuenta como una (CLAVE_GENERAL).
 *
 * @returns {Array<{ key, name, color, terminada }>}
 */
export function salasDelCampeonato(championship, tracks = [], divisions = []) {
    const carreras = (tracks || []).filter(cuenta);
    const hayCarreras = carreras.length > 0;
    if (championship?.divisionsConfig?.enabled && divisions.length > 0) {
        return [...divisions]
            .sort((a, b) => (a.order || 0) - (b.order || 0))
            .map(div => ({
                key: div.id,
                name: div.name || '',
                color: div.color || '',
                terminada: hayCarreras && carreras.every(t => tienePosiciones(t.results?.divisions?.[div.id])),
            }));
    }
    return [{
        key: CLAVE_GENERAL,
        name: '',
        color: '',
        terminada: hayCarreras && carreras.every(t => tienePosiciones(t.results) ||
            Object.values(t.results?.divisions || {}).some(tienePosiciones)),
    }];
}

/**
 * Salas con su podio actual, con la misma clasificación que la web pública
 * (fusiones de identidad, entradas invalidadas por uso de autos, sanciones).
 *
 * @returns {Array<{ key, name, color, terminada, podium }>}
 */
export function salasConPodio({ championship, teams = [], tracks = [], penalties = [], divisions = [], pilotIdentities = [], declarations = {}, racingTeams = [] }) {
    const salas = salasDelCampeonato(championship, tracks, divisions);
    // Sin salas, una «división» sin filtro de pilotos da la clasificación general
    const bloques = salas.length === 1 && salas[0].key === CLAVE_GENERAL
        ? [{ id: CLAVE_GENERAL, drivers: [] }]
        : divisions;
    const tablas = clasificacionesPorDivision({ championship, teams, tracks, penalties, divisions: bloques, pilotIdentities, declarations });
    const cocheDe = selectorDeCoches({ championship, tracks, pilotIdentities, declarations });
    const equipoDe = selectorDeEquipos({ championship, tracks, pilotIdentities, racingTeams });
    // `completar` viaja con la sala: al regenerar, el podio guardado conserva
    // nombres y puntos, pero sus coches y equipos se vuelven a buscar.
    return salas.map(s => {
        const completar = (podium) => podium.map(p => ({ ...p, ...cocheDe(p.name, s.key, p.pos), team: equipoDe(p.name, s.key) }));
        return { ...s, completar, podium: completar(podioDe(tablas[s.key] || [])) };
    });
}

const ordenDeCarrera = (a, b) => String(a.date || '').localeCompare(String(b.date || '')) || (Number(a.round) || 0) - (Number(b.round) || 0);

/** Carreras que ya corrió una sala, en orden. */
const carrerasCorridas = (tracks, salaKey) => (tracks || []).filter(cuenta).filter(t => salaKey === CLAVE_GENERAL
    ? tienePosiciones(t.results) || Object.values(t.results?.divisions || {}).some(tienePosiciones)
    : tienePosiciones(t.results?.divisions?.[salaKey])).sort(ordenDeCarrera);

/**
 * Equipo (apartado «Equipos») de cada piloto el día de la última carrera de
 * su sala: quien cambió de equipo después ganó con el anterior.
 *
 * @returns {(nombre, salaKey) => string} nombre del equipo, '' si no tenía
 */
export function selectorDeEquipos({ championship, tracks = [], pilotIdentities = [], racingTeams = [] }) {
    const clave = resolverClaveClasificacion(championship, pilotIdentities);
    const miembros = (racingTeams || []).flatMap(eq => (eq.members || [])
        .filter(m => m?.pilot)
        .map(m => ({ piloto: clave(m.pilot), equipo: eq.name || '', from: m.from || '', to: m.to || '' })));
    return (nombre, salaKey = CLAVE_GENERAL) => {
        const piloto = clave(nombre);
        const fecha = String(carrerasCorridas(tracks, salaKey).at(-1)?.date || '').slice(0, 10);
        return miembros
            .filter(m => m.piloto === piloto && (fecha ? m.from <= fecha && (!m.to || m.to >= fecha) : !m.to))
            .sort((a, b) => b.from.localeCompare(a.from))[0]?.equipo || '';
    };
}

/**
 * Elige el coche con el que sale cada piloto en la imagen:
 *   1. Si el campeonato fija coches por carrera, el de la última carrera que
 *      corrió la sala: el que usó el piloto y, si no consta, el permitido.
 *   2. Si los pilotos eligen coche, el que más usó; si no consta, el primero
 *      que declaró.
 *   3. Si no hay ninguno, solo la categoría.
 *
 * @returns {(nombre, salaKey, pos) => { car: string, category: string }}
 */
export function selectorDeCoches({ championship, tracks = [], pilotIdentities = [], declarations = {} }) {
    const clave = resolverClaveClasificacion(championship, pilotIdentities);
    const inscritos = applyDeclarations(flattenRegistrations(championship?.registrations || []), declarations);
    const categorias = championship?.categories || [];
    const unica = categorias.length === 1 ? categorias[0] : '';

    const usadoEn = (track, piloto) => {
        const bloques = [track.carsUsed, ...Object.values(track.results?.divisions || {}).map(d => d.carsUsed)];
        for (const bloque of bloques) {
            const uso = Object.entries(bloque || {}).find(([n, coche]) => coche && typeof coche === 'string' && clave(n) === piloto);
            if (uso) return uso[1];
        }
        return '';
    };

    return (nombre, salaKey = CLAVE_GENERAL, pos = 1) => {
        const piloto = clave(nombre);
        const corridas = carrerasCorridas(tracks, salaKey);

        const ultima = corridas.filter(t => t.specificCars && (t.allowedCars || []).some(Boolean)).at(-1);
        if (ultima) {
            const permitidos = ultima.allowedCars.filter(Boolean);
            return {
                car: usadoEn(ultima, piloto) || permitidos[(pos - 1) % permitidos.length],
                category: ultima.category || unica,
            };
        }

        const usos = {};
        corridas.forEach(t => {
            const coche = usadoEn(t, piloto);
            if (coche) usos[coche] = (usos[coche] || 0) + 1;
        });
        const masUsado = Object.entries(usos).sort((a, b) => b[1] - a[1])[0]?.[0];
        const declarado = inscritos.find(reg => (reg.declaredCars || []).some(Boolean)
            && [reg.gt7Id, reg.psnId].some(n => n && clave(n) === piloto))?.declaredCars.find(Boolean);
        const car = masUsado || declarado || '';
        // Con varias categorías no se sabe de cuál es el coche: se omite
        return { car, category: unica || (car ? '' : corridas.at(-1)?.category || '') };
    };
}

/** Los tres primeros de una clasificación, sin coche ni equipo (ver salasConPodio). */
export function podioDe(driverStandings = []) {
    return (driverStandings || []).slice(0, 3).map((d, i) => ({
        pos: i + 1,
        name: d.name,
        points: d.totalPoints ?? 0,
        wins: d.wins ?? 0,
    }));
}

// Ambientación por nombre de sala: las salas suelen llevar nombre de dioses.
const TEMAS = [
    [/zeus|j[uú]piter/, 'Zeus, king of the Greek gods: dark stormy sky with crackling lightning, white marble Greek temple columns, gold highlights'],
    [/poseid[oó]n|neptun/, 'Poseidon, god of the sea: deep ocean blues, crashing waves and sea spray, a golden trident motif, silver-white highlights'],
    [/morfeo|morpheus|hypnos|hipnos/, 'Morpheus, god of dreams: a dreamlike night sky, soft swirling mist, stars and a crescent moon, ethereal glow'],
    [/hades|plut[oó]n/, 'Hades, god of the underworld: dark volcanic landscape, embers and blue spectral flames'],
    [/thor/, 'Thor, Norse god of thunder: storm clouds, lightning and a mighty hammer motif, Nordic runes'],
    [/lok[iy]/, 'Loki, Norse trickster god: emerald mist, serpentine motifs, mischievous magical glow'],
    [/ares|marte|mars/, 'Ares, god of war: blazing red sky, bronze shields and spears, battlefield dust'],
    [/atenea|athena|minerva/, 'Athena, goddess of wisdom: olive branches, an owl motif, Parthenon columns in golden light'],
    [/apolo|apollo/, 'Apollo, god of the sun: radiant golden sunrise, sun rays and a laurel wreath'],
    [/hermes|mercurio/, 'Hermes, messenger god: winged motifs and streaks of speed across a bright sky'],
];

export function temaDeSala(nombreSala = '') {
    const n = String(nombreSala).toLowerCase();
    return TEMAS.find(([re]) => re.test(n))?.[1]
        || 'a grand championship celebration: trophy glow, golden light beams and fireworks';
}

// Qué aspecto tiene cada clase de GT7, para cuando el modelo no conozca el
// coche o solo se sepa la categoría.
const ASPECTO_CATEGORIA = {
    Gr1: 'Le Mans prototype with closed cockpit and large rear wing',
    Gr2: 'Super GT GT500-style touring race car with very wide aero bodywork',
    Gr3: 'GT3-class racing car with racing livery and rear wing',
    Gr4: 'GT4-class racing car, close to the production model, with racing livery',
    GrB: 'rally car with wide arches and roof scoop',
    Street: 'road-going sports car, not a GT3 race car',
    GrX: 'special one-off performance car',
};

const comillas = (s) => String(s ?? '').replace(/"/g, "'");

/**
 * Prompt para el generador de imágenes. Va en inglés (es como mejor
 * responden los modelos) con el texto de la imagen tal cual, en español.
 */
export function construirPromptPodio({ championshipName, salaName, color, podium = [] }) {
    const colorTexto = color ? ` (${String(color).toUpperCase()})` : '';
    const lugares = { 1: 'center (1st, gold)', 2: 'left (2nd, silver)', 3: 'right (3rd, bronze)' };
    const coches = podium.map(p => {
        const aspecto = ASPECTO_CATEGORIA[p.category];
        const clase = aspecto ? `${CATEGORY_TO_CAR_CLASS[p.category]} ${aspecto}` : 'race car';
        const modelo = p.car ? `${comillas(p.car)}${aspecto ? ` (${clase})` : ''}` : clase;
        return `${lugares[p.pos]}: ${modelo}`;
    }).join('; ');
    const hayModelos = podium.some(p => p.car);
    const escalones = podium.map(p => `"${p.pos} · ${comillas(p.name)} · ${p.points} PTS"${p.team ? ` with a smaller second line "${comillas(p.team)}"` : ''}`).join(', ');
    const subtitulo = salaName ? `SALA ${comillas(salaName).toUpperCase()} · CAMPEONES` : 'CAMPEONES';
    return [
        'Square 1:1 motorsport championship winners poster, cinematic and premium.',
        `Theme: ${temaDeSala(salaName)}${color ? `, with ${color.toUpperCase()} as the main accent colour` : ''}.`,
        'Center: a three-step winners podium under stadium floodlights at night, wet asphalt reflections, confetti.',
        coches ? `In front of the podium, the cars from Gran Turismo 7 in podium order: ${coches}.` : '',
        hayModelos ? 'Each car must be exactly the named real model, with its true body shape, proportions, wheels and headlights; never replace it with another make or model.' : '',
        `Bold modern racing typography, text exactly as written: top "${comillas(championshipName).toUpperCase()}", below it "${subtitulo}".`,
        escalones ? `On the podium steps: ${escalones}.` : '',
        `Accent colour${colorTexto} in lights and typography. No other text, no logos or game branding on banners or cars, no watermarks.`,
        'Keep the bottom 18% of the image as empty wet asphalt, with no cars or text there.',
    ].filter(Boolean).join(' ');
}
