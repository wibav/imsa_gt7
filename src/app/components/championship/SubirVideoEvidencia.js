"use client";
import { useRef, useState } from 'react';
import { useI18n, traducir } from '../../i18n';
import { auth } from '../../api/firebase/firebaseConfig';
import {
    VIDEO_MAX_BYTES, VIDEO_MAX_MB, VIDEO_MAX_SEGUNDOS, VIDEOS_POR_FORMULARIO, claveErrorVideo, huecosLibres,
} from '../../utils/videoEvidencia';

const FUNCION = 'https://us-central1-imsa-bd5b6.cloudfunctions.net/subir_video_youtube';

async function llamarFuncion(cuerpo) {
    // Con sesión de comisario o admin, la función no aplica el cupo por conexión
    const token = auth.currentUser ? await auth.currentUser.getIdToken().catch(() => null) : null;
    const falloDeRed = () => { throw Object.assign(new Error('red'), { codigo: 'red' }); };
    const res = await fetch(FUNCION, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(cuerpo),
    }).catch(falloDeRed);
    const datos = await res.json().catch(() => ({}));
    if (!res.ok || !datos.ok) throw Object.assign(new Error(datos.error || `HTTP ${res.status}`), { codigo: datos.error });
    return datos;
}

/** Duración del clip en segundos, o null si el navegador no sabe leerla. */
function duracionDe(file) {
    return new Promise(resolve => {
        const url = URL.createObjectURL(file);
        const video = document.createElement('video');
        const fin = (valor) => { URL.revokeObjectURL(url); resolve(valor); };
        video.preload = 'metadata';
        video.onloadedmetadata = () => fin(Number.isFinite(video.duration) ? video.duration : null);
        video.onerror = () => fin(null);
        setTimeout(() => fin(null), 8000);
        video.src = url;
    });
}

/** PUT del archivo a la sesión de YouTube, con progreso. Devuelve el id del vídeo. */
function enviarAYoutube(uploadUrl, file, onProgreso) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('PUT', uploadUrl);
        xhr.setRequestHeader('Content-Type', file.type);
        xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgreso(Math.round((e.loaded / e.total) * 100)); };
        xhr.onload = () => {
            try {
                const datos = JSON.parse(xhr.responseText || '{}');
                if (xhr.status >= 200 && xhr.status < 300 && datos.id) resolve(datos.id);
                else reject(new Error(datos.error?.message || `YouTube ${xhr.status}`));
            } catch { reject(new Error(`YouTube ${xhr.status}`)); }
        };
        xhr.onerror = () => reject(Object.assign(new Error('red'), { codigo: 'red' }));
        xhr.send(file);
    });
}

/**
 * Botón «Subir clips a YouTube» de los formularios de reclamación, descargo y
 * alegación. Se pueden elegir varios: van uno tras otro, directos del
 * navegador a YouTube como «Oculto», y cada enlace se añade a las pruebas con
 * onSubido(url) (si devuelve false, no se pudo guardar). Con `evidencias` (la
 * lista del formulario), quitar un clip devuelve su hueco. Ver utils/videoEvidencia.
 *
 * Con `admin` (panel de comisarios): textos en español y sin el máximo de
 * clips por formulario ni el de duración; el de tamaño se mantiene.
 *
 * El vídeo lleva en YouTube el contexto del incidente (título y
 * descripción): con `claimId` la función lo lee de la reclamación guardada;
 * en una reclamación nueva viaja el borrador del formulario (`contexto`).
 * Mientras `bloqueo` traiga una clave de texto, el botón explica qué falta
 * rellenar antes de subir.
 *
 * @param {'reclamacion'|'descargo'|'alegacion'} tipo
 * @param {{ reporterName?, accusedNames?, lap?, minute?, description?, autor?, texto? }} contexto
 */
export default function SubirVideoEvidencia({ tipo, championshipId, trackId, claimId, contexto, bloqueo, evidencias, onSubido, onOcupado, admin = false }) {
    const { t } = useI18n();
    const v = (clave, vars) => (admin
        ? traducir('es', `formularios.video.${clave}`, vars)
        : t(`formularios.video.${clave}`, vars));
    const [estado, setEstado] = useState('libre'); // libre | preparando | subiendo
    const [progreso, setProgreso] = useState(0);
    const [turno, setTurno] = useState({ i: 1, n: 1 });
    const [errores, setErrores] = useState([]); // [{ nombre, texto }]
    const [subidos, setSubidos] = useState([]); // enlaces subidos desde aquí
    const [avisos, setAvisos] = useState(0);
    const archivo = useRef(null);

    const ocupado = estado !== 'libre';
    const libres = admin ? Infinity : huecosLibres(subidos, evidencias || subidos);
    const usados = admin ? 0 : VIDEOS_POR_FORMULARIO - libres;
    const agotado = libres === 0;

    /** Motivo por el que el archivo no se puede subir, o null. */
    const revisar = async (file) => {
        if (!file.type.startsWith('video/')) return v('errTipo');
        if (file.size > VIDEO_MAX_BYTES) return v('errTamano', { mb: VIDEO_MAX_MB });
        if (admin) return null;
        const segundos = await duracionDe(file);
        return segundos !== null && segundos > VIDEO_MAX_SEGUNDOS + 1 ? v('errDuracion', { seg: VIDEO_MAX_SEGUNDOS }) : null;
    };

    const subirUno = async (file) => {
        setEstado('preparando');
        setProgreso(0);
        const { uploadUrl, registroId } = await llamarFuncion({
            accion: 'iniciar', tipo, championshipId,
            trackId: trackId || undefined, claimId: claimId || undefined,
            contexto: contexto || undefined,
            tamano: file.size, mime: file.type,
        });
        setEstado('subiendo');
        const videoId = await enviarAYoutube(uploadUrl, file, setProgreso);
        // La confirmación solo deja traza: si falla, el enlace ya sirve
        llamarFuncion({ accion: 'confirmar', registroId, videoId }).catch(() => {});
        return `https://youtu.be/${videoId}`;
    };

    const elegir = async (e) => {
        const elegidos = [...(e.target.files || [])];
        e.target.value = '';
        if (elegidos.length === 0) return;
        setErrores([]);
        setAvisos(0);
        setEstado('preparando');
        onOcupado?.(true);
        const fallo = (file, texto) => setErrores(prev => [...prev, { nombre: file.name, texto }]);
        try {
            const validos = [];
            for (const file of elegidos) {
                const motivo = await revisar(file);
                if (motivo) fallo(file, motivo);
                else if (validos.length >= libres) fallo(file, v('errSobran', { n: VIDEOS_POR_FORMULARIO }));
                else validos.push(file);
            }
            // De uno en uno: el progreso se entiende y la conexión no se reparte
            for (let i = 0; i < validos.length; i++) {
                setTurno({ i: i + 1, n: validos.length });
                try {
                    const url = await subirUno(validos[i]);
                    setSubidos(prev => [...prev, url]);
                    if ((await onSubido(url)) === false) fallo(validos[i], v('errGuardar', { url }));
                    else setAvisos(n => n + 1);
                } catch (err) {
                    // Sin servicio, sin cupo o sin red, los siguientes fallarían igual
                    fallo(validos[i], v(claveErrorVideo(err.codigo, admin)));
                    validos.slice(i + 1).forEach(f => fallo(f, v('errOmitido')));
                    break;
                }
            }
        } finally {
            setEstado('libre');
            onOcupado?.(false);
        }
    };

    return (
        <div className="space-y-2">
            <div className="bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2 text-amber-100 text-xs">
                🎥 {v('requisitos')}
            </div>
            <button type="button" onClick={() => archivo.current?.click()} disabled={ocupado || agotado || !!bloqueo}
                className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg text-sm font-semibold bg-red-600 hover:bg-red-700 text-white disabled:opacity-50 transition-all">
                {estado === 'preparando' ? `⏳ ${v('preparando')}`
                    : estado === 'subiendo' ? `⏳ ${v('subiendo', { ...turno, p: progreso })}`
                        : `🎬 ${subidos.length === 0 || (!admin && usados === 0) ? v('subir')
                            : admin ? v('subirOtroAdmin') : v('subirOtro', { i: usados, n: VIDEOS_POR_FORMULARIO })}`}
            </button>
            {estado === 'subiendo' && (
                <div className="h-2 bg-white/10 rounded-full overflow-hidden" role="progressbar" aria-valuenow={progreso} aria-valuemin={0} aria-valuemax={100}>
                    <div className="h-full bg-red-500 transition-all" style={{ width: `${progreso}%` }} />
                </div>
            )}
            <input ref={archivo} type="file" accept="video/*" multiple={libres > 1} onChange={elegir} className="hidden" aria-label={v('subir')} />
            {bloqueo && !ocupado && <p className="text-amber-300 text-xs">{v(bloqueo)}</p>}
            <p className="text-gray-500 text-xs">
                {agotado ? v('errMaximo', { n: VIDEOS_POR_FORMULARIO }) : v(admin ? 'ayudaAdmin' : 'ayuda', { n: VIDEOS_POR_FORMULARIO, seg: VIDEO_MAX_SEGUNDOS, mb: VIDEO_MAX_MB })}
            </p>
            {avisos > 0 && <p className="text-green-300 text-xs" role="status">✅ {v('subido')}{avisos > 1 ? ` (${avisos})` : ''}</p>}
            {errores.map(({ nombre, texto }, i) => (
                <p key={i} className="text-red-300 text-xs break-words" role="alert">❌ <span className="font-semibold">{nombre}:</span> {texto}</p>
            ))}
            {!admin && <p className="text-gray-400 text-xs pt-1">{v('o')}</p>}
        </div>
    );
}
