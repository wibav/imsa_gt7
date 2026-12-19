"use client";
import { useId, useMemo, useState } from 'react';
import { claveNombre } from '../../utils/nombresPiloto';
import { coincide, textoBusqueda } from '../../utils/buscarPilotos';

const MAX_SUGERENCIAS = 8;
const CAMPO = 'w-full min-h-[44px] px-4 py-2 bg-white/10 border border-white/30 rounded-lg text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-orange-500';

/**
 * Panel para crear o corregir una fusión. `borrador`:
 *   { id, nombres, incluidos, canonical, canonicalEditado, nota }
 * El estado vive en la página; aquí solo se pinta y se avisa con onCambiar.
 */
export default function PanelFusion({
    borrador, apariciones, indice, conflictos, guardando, error,
    onCambiar, onGuardar, onCancelar, onDeshacer, onAbrirFusion,
}) {
    const { id, nombres, incluidos, canonical, nota } = borrador;
    const visible = canonical.trim();
    const total = incluidos.reduce((a, n) => a + (apariciones[n] || 0), 0);
    const idNombre = useId();
    const idNota = useId();

    const alternar = (n) => onCambiar({
        incluidos: incluidos.includes(n) ? incluidos.filter(x => x !== n) : [...incluidos, n],
    });

    return (
        <section aria-label={id ? 'Editar fusión' : 'Nueva fusión'}
            className="bg-gradient-to-br from-slate-800 to-slate-900 border border-orange-500/50 rounded-xl">
            <div className="p-5 space-y-5">
            <div className="flex items-center justify-between gap-3">
                <h2 className="text-xl font-bold text-white">{id ? 'Editar fusión' : 'Nueva fusión'}</h2>
                <button type="button" onClick={onCancelar} aria-label="Cerrar el panel"
                    className="min-w-[44px] min-h-[44px] rounded-lg text-gray-300 hover:bg-white/10 hover:text-white transition-colors">✕</button>
            </div>

            {error && (
                <p role="alert" className="bg-red-500/10 border border-red-400/40 text-red-200 rounded-lg px-3 py-2 text-sm break-words">{error}</p>
            )}

            {conflictos.length > 0 && (
                <div className="bg-red-500/10 border border-red-400/40 rounded-lg p-3">
                    <p className="text-red-200 text-sm font-semibold mb-1">⚠️ Probablemente son personas distintas</p>
                    <ul className="text-red-200 text-xs space-y-1">
                        {conflictos.map(c => (
                            <li key={`${c.a}|${c.b}`}>&ldquo;{c.a}&rdquo; y &ldquo;{c.b}&rdquo; puntuaron juntos en {c.veces} carrera(s). Desmarca uno.</li>
                        ))}
                    </ul>
                </div>
            )}

            <div>
                <label htmlFor={idNombre} className="block text-sm font-medium text-gray-200 mb-2">Nombre que se mostrará en toda la web</label>
                {/* Editable a mano: el nombre correcto puede no estar bien escrito en ningún sitio */}
                <input id={idNombre} type="text" value={canonical} placeholder="Ej: NANO_VR2" className={CAMPO}
                    onChange={e => onCambiar({ canonical: e.target.value, canonicalEditado: true })} />
                {visible && !incluidos.includes(visible) && (
                    <p className="text-xs text-blue-200 mt-2">&ldquo;{visible}&rdquo; es un nombre nuevo: los marcados abajo pasarán a ser sus alias.</p>
                )}
            </div>

            <fieldset>
                <legend className="text-sm font-medium text-gray-200 mb-2">Nombres de este piloto ({incluidos.length})</legend>
                <div className="space-y-2">
                    {nombres.map(n => (
                        <div key={n} className={`flex items-center gap-2 min-h-[48px] rounded-lg pr-1 ${n === visible ? 'bg-orange-500/15' : 'bg-white/5'}`}>
                            <label className="flex items-center gap-3 flex-1 min-w-0 min-h-[48px] pl-3 cursor-pointer rounded-lg hover:bg-white/5">
                                <input type="checkbox" checked={incluidos.includes(n)} onChange={() => alternar(n)} className="w-4 h-4 flex-shrink-0 accent-orange-500" />
                                <span className="min-w-0 py-1">
                                    <span className={`block text-sm break-all ${incluidos.includes(n) ? 'text-white' : 'text-gray-400 line-through'}`}>{n}</span>
                                    <span className="block text-gray-400 text-xs">
                                        {apariciones[n] ? `${apariciones[n]} ${apariciones[n] === 1 ? 'aparición' : 'apariciones'}` : 'sin datos'}
                                    </span>
                                </span>
                            </label>
                            {n === visible ? (
                                <span className="px-3 text-xs font-semibold text-orange-300 flex-shrink-0">✓ Es el visible</span>
                            ) : incluidos.includes(n) && (
                                <button type="button" onClick={() => onCambiar({ canonical: n, canonicalEditado: true })} aria-label={`Mostrar como ${n}`}
                                    className="min-h-[44px] px-3 rounded-lg text-xs text-gray-200 hover:bg-white/15 hover:text-white transition-colors flex-shrink-0">Usar este</button>
                            )}
                        </div>
                    ))}
                </div>
                <AnadirNombre apariciones={apariciones} indice={indice} nombres={nombres} idActual={id}
                    onAnadir={n => onCambiar({ nombres: [...nombres, n], incluidos: [...incluidos, n] })}
                    onAbrirFusion={onAbrirFusion} />
            </fieldset>

            <div>
                <label htmlFor={idNota} className="block text-sm font-medium text-gray-200 mb-2">Nota (opcional)</label>
                <input id={idNota} type="text" value={nota} onChange={e => onCambiar({ nota: e.target.value })}
                    placeholder="Ej: cambió de GT7 ID en marzo de 2026" className={CAMPO} />
            </div>

            </div>

            {/* Fijo abajo: con muchos nombres, «Guardar» quedaba fuera de la vista */}
            <div className="space-y-2 xl:sticky xl:bottom-0 px-5 py-4 bg-slate-900 border-t border-white/15 rounded-b-xl">
                <p className="text-sm text-gray-300">
                    {incluidos.length} nombres con {total} apariciones se verán como <strong className="text-orange-300 break-words">{visible || '—'}</strong>.
                    Los datos guardados no cambian.
                </p>
                <div className="flex flex-wrap gap-3">
                    <button type="button" onClick={onGuardar} disabled={guardando || new Set([visible, ...incluidos]).size < 2 || !visible}
                        className="flex-1 min-h-[48px] px-4 whitespace-nowrap bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-700 hover:to-red-700 text-white font-bold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed">
                        {guardando ? '⏳ Guardando…' : id ? 'Guardar cambios' : 'Fusionar'}
                    </button>
                    <button type="button" onClick={onCancelar} disabled={guardando}
                        className="min-h-[48px] px-6 bg-slate-600 hover:bg-slate-700 text-white font-bold rounded-lg transition-all">Cancelar</button>
                </div>
                {id && (
                    <button type="button" onClick={onDeshacer} disabled={guardando}
                        className="min-h-[44px] text-sm text-red-300 hover:text-red-200 hover:underline">
                        Deshacer esta fusión
                    </button>
                )}
            </div>
        </section>
    );
}

/** Campo para sumar un nombre que el parecido no juntó, o uno que aún no está en los datos. */
function AnadirNombre({ apariciones, indice, nombres, idActual, onAnadir, onAbrirFusion }) {
    const [texto, setTexto] = useState('');
    const idCampo = useId();
    const exacto = texto.trim();

    const sugerencias = useMemo(() => {
        if (textoBusqueda(texto).length < 2) return [];
        const vistos = new Set(nombres);
        // Los alias de otras fusiones también salen, aunque no estén en los datos
        const deFusiones = [...new Set(indice.values())].flatMap(i => [i.canonical, ...(i.aliases || [])]);
        return [...new Set([...Object.keys(apariciones), ...deFusiones])]
            .filter(n => !vistos.has(n) && coincide(n, texto))
            .map(n => {
                const otra = indice.get(claveNombre(n));
                return { n, otra: otra && otra.id !== idActual ? otra : null };
            })
            .sort((a, b) => !!a.otra - !!b.otra || (apariciones[b.n] || 0) - (apariciones[a.n] || 0));
    }, [texto, apariciones, indice, nombres, idActual]);

    const anadir = (n) => { onAnadir(n); setTexto(''); };
    const existe = nombres.includes(exacto) || sugerencias.some(s => claveNombre(s.n) === claveNombre(exacto));

    return (
        <div className="mt-3">
            <label htmlFor={idCampo} className="block text-sm text-gray-300 mb-1">Añadir otro nombre</label>
            <input id={idCampo} type="text" value={texto} onChange={e => setTexto(e.target.value)} autoComplete="off"
                placeholder="Escribe al menos 2 letras" className={CAMPO} />
            {sugerencias.length > 0 && (
                <ul className="mt-2 rounded-lg border border-white/15 divide-y divide-white/10 overflow-hidden">
                    {sugerencias.slice(0, MAX_SUGERENCIAS).map(({ n, otra }) => (
                        <li key={n}>
                            <button type="button" onClick={() => (otra ? onAbrirFusion(otra) : anadir(n))}
                                className="w-full min-h-[44px] px-3 py-2 flex items-center justify-between gap-3 text-left text-sm bg-white/5 hover:bg-white/15 transition-colors">
                                <span className="text-white min-w-0 break-all">{n}</span>
                                <span className={`text-xs flex-shrink-0 ${otra ? 'text-amber-300' : 'text-gray-300'}`}>
                                    {otra ? `Ya en ${otra.canonical} · abrir` : `+ Añadir · ${apariciones[n]}`}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {sugerencias.length > MAX_SUGERENCIAS && (
                <p className="text-xs text-gray-400 mt-1">Y {sugerencias.length - MAX_SUGERENCIAS} más: escribe algo más para afinar.</p>
            )}
            {exacto.length >= 2 && !existe && (
                <button type="button" onClick={() => anadir(exacto)}
                    className="mt-2 min-h-[44px] text-sm text-blue-200 hover:text-white hover:underline text-left break-all">
                    + Añadir &ldquo;{exacto}&rdquo; aunque no esté en los datos
                </button>
            )}
        </div>
    );
}
