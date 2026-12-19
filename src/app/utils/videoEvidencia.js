/**
 * Clips de prueba subidos a YouTube desde los formularios de reclamación,
 * descargo y alegación.
 *
 * El navegador del piloto envía el vídeo directamente a YouTube: la función
 * subir_video_youtube (functions-node) abre una sesión de subida de un solo
 * uso en la cuenta de las reclamaciones y devuelve su dirección. La
 * autorización de esa cuenta nunca sale del servidor. El vídeo es público:
 * Gemini dejó de abrir los ocultos (403, diciembre de 2026) y el comisario IA
 * no podría analizarlo.
 *
 * Límites compartidos por la web y la función. Módulo puro: sin React ni
 * Firebase.
 */

/** Los clips de un incidente duran 15-30 s: 300 MB sobran incluso en 4K. */
export const VIDEO_MAX_MB = 300;
export const VIDEO_MAX_BYTES = VIDEO_MAX_MB * 1024 * 1024;
export const VIDEO_MAX_SEGUNDOS = 60;
export const VIDEOS_POR_FORMULARIO = 3;

/** Límites diarios de la función, para no agotar el cupo de YouTube. */
export const SUBIDAS_POR_IP_DIA = 10;
export const SUBIDAS_TOTALES_DIA = 60;

export const TIPOS_VIDEO = {
    reclamacion: 'Reclamación',
    descargo: 'Descargo',
    alegacion: 'Alegación',
};

// YouTube no admite < ni > en título ni descripción
const limpio = (v, max = 200) => {
    const s = String(v ?? '').replace(/[<>]/g, '').replace(/\s+\n/g, '\n').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * Momento del incidente que manda el formulario: lo único de la reclamación
 * que acaba en YouTube. El vídeo es público, así que ni los nombres ni la
 * acusación salen de la web.
 */
export function contextoSeguro(c = {}) {
    if (!c || typeof c !== 'object') return {};
    return { lap: limpio(c.lap, 10), minute: limpio(c.minute, 10) };
}

const carreraTexto = ({ carrera, ronda }) => (carrera ? `${ronda ? `R${ronda} · ` : ''}${limpio(carrera, 60)}` : '');

/** Título público del vídeo (máximo 100 caracteres): «Incidente · R3 · SUGO». */
export function tituloVideo({ campeonato, carrera, ronda }) {
    return limpio(['Incidente', carreraTexto({ carrera, ronda }) || limpio(campeonato, 60)].filter(Boolean).join(' · '), 100);
}

/** Descripción pública del vídeo: dónde y cuándo, sin nombres ni acusaciones. */
export function descripcionVideo({ campeonato, carrera, ronda, fecha, reclamacion = {}, url }) {
    const momento = [
        reclamacion.lap ? `vuelta ${limpio(reclamacion.lap, 10)}` : '',
        reclamacion.minute ? `minuto ${limpio(reclamacion.minute, 10)}` : '',
    ].filter(Boolean).join(' · ');
    const dia = /^\d{4}-\d{2}-\d{2}/.test(String(fecha || '')) ? String(fecha).slice(0, 10).split('-').reverse().join('-') : '';
    return [
        `Incidente de carrera · ${limpio(campeonato, 100)}`,
        carrera && `Carrera: ${carreraTexto({ carrera, ronda })}${dia ? ` · ${dia}` : ''}`,
        momento && `Momento: ${momento}`,
        url && `\n${url}`,
    ].filter(Boolean).join('\n');
}

/** Errores de la función → clave de texto del formulario. */
export const ERRORES_VIDEO = {
    tipo: 'errTipo',
    tamano: 'errTamano',
    limite: 'errLimite',
    red: 'errRed',
};

/**
 * Clave de texto de un fallo de subida. Solo se habla de la conexión cuando
 * de verdad falló la red: un error del servidor (autorización de YouTube
 * caducada, YouTube que rechaza…) no lo arregla el piloto reintentando.
 */
export function claveErrorVideo(codigo, admin = false) {
    if (admin && codigo === 'autorizacion') return 'errAutorizacionAdmin';
    return ERRORES_VIDEO[codigo] || 'errServicio';
}

/** Huecos libres del formulario: solo cuentan los clips subidos que siguen en la lista. */
export function huecosLibres(subidos = [], evidencias = [], maximo = VIDEOS_POR_FORMULARIO) {
    return Math.max(0, maximo - subidos.filter(u => evidencias.includes(u)).length);
}
