"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "../../context/AuthContext";
import { FirebaseService } from "../../services/firebaseService";
import {
    agruparCandidatos,
    conflictosDeGrupo,
    nombresPorCarrera,
    paresDescartadosDesde,
} from "../../utils/pilotIdentityMatcher";
import { claveNombre } from "../../utils/nombresPiloto";
import { coincide, filtrarFusiones, indiceDeFusiones, textoBusqueda } from "../../utils/buscarPilotos";
import LoadingSkeleton from "../../components/common/LoadingSkeleton";
import PanelFusion from "./PanelFusion";

const ORDENES = [['nombre', 'Nombre (A-Z)'], ['reciente', 'Última modificación'], ['apariciones', 'Más apariciones']];
const fechaCorta = (iso) => (iso ? new Date(iso).toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

/**
 * Fusión de identidades de piloto — solo Administrador de Plataforma.
 *
 * GT7 permite cambiar el GT7 ID tres veces, así que el mismo piloto termina
 * escrito de varias formas y sus estadísticas se parten. Aquí se unifican.
 *
 * La pantalla PROPONE; quien decide es la persona. Nada se fusiona solo, no
 * hay acción masiva, y la previsualización avisa de los dos casos peligrosos:
 * nombres que compartieron carrera (son dos personas) y alias que aparecen
 * juntos en la misma clasificación. Ver docs/PLAN_FUSION_PILOTOS.md.
 *
 * Un solo buscador para todo: las pestañas (fusionados, por revisar,
 * descartados) enseñan cuántos coinciden en cada una, y el panel de edición
 * queda a la vista mientras se recorre la lista.
 */
export default function PilotsAdminPage() {
    const router = useRouter();
    const { currentUser, isPlatformOwner, loading: authLoading } = useAuth();

    const [loading, setLoading] = useState(true);
    const [datos, setDatos] = useState({ apariciones: {}, carreras: [] });
    const [identities, setIdentities] = useState([]);
    const [dismissals, setDismissals] = useState([]);
    // Fusión abierta en el panel (ver PanelFusion), o null. `inicial` guarda
    // cómo estaba al abrirla, para avisar antes de perder cambios.
    const [borrador, setBorrador] = useState(null);
    const [pestana, setPestana] = useState('fusionados');
    const [orden, setOrden] = useState('nombre');
    const [aviso, setAviso] = useState('');
    const [errorPanel, setErrorPanel] = useState('');
    const panelRef = useRef(null);
    const [busqueda, setBusqueda] = useState('');
    const [guardando, setGuardando] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        if (!authLoading && !currentUser) router.push('/login');
    }, [currentUser, authLoading, router]);

    useEffect(() => { cargar(); }, []);

    useEffect(() => {
        if (!aviso) return;
        const id = setTimeout(() => setAviso(''), 6000);
        return () => clearTimeout(id);
    }, [aviso]);

    /** Tras guardar: solo fusiones y descartes, sin volver a contar nombres ni perder el sitio. */
    const refrescar = async () => {
        try {
            const [ids, descartes] = await Promise.all([
                FirebaseService.getPilotIdentities(),
                FirebaseService.getPilotDismissals(),
            ]);
            setIdentities(ids);
            setDismissals(descartes);
        } catch (e) {
            setError('El cambio se guardó, pero no se pudo actualizar la lista: ' + e.message);
        }
    };

    const cargar = async () => {
        try {
            setLoading(true);
            // Aquí se administran: siempre lo que hay en Firestore, no la copia del navegador
            FirebaseService.invalidatePilotIdentitiesCache();
            const [champs, ids, descartes] = await Promise.all([
                FirebaseService.getChampionships(),
                FirebaseService.getPilotIdentities(),
                FirebaseService.getPilotDismissals(),
            ]);
            setIdentities(ids);
            setDismissals(descartes);

            // Se cuentan las apariciones de cada nombre para poder ordenar los
            // candidatos por peso y proponer el canónico más usado.
            const apariciones = {};
            const carreras = [];
            const suma = (nombre, cuantas = 1) => {
                const n = String(nombre || '').trim();
                if (!n) return;
                apariciones[n] = (apariciones[n] || 0) + cuantas;
            };

            for (const champ of champs) {
                (champ.registrations || []).forEach(reg => {
                    const entradas = Array.isArray(reg.drivers) && reg.drivers.length ? reg.drivers : [reg];
                    entradas.forEach(e => [e.gt7Id, e.psnId, e.name].forEach(n => suma(n)));
                });
                (champ.drivers || []).forEach(d => suma(d.name));
                const tracks = await FirebaseService.getTracksByChampionship(champ.id).catch(() => []);
                tracks.forEach(t => {
                    Object.keys(t.points || {}).forEach(n => suma(n));
                    Object.values(t.results?.divisions || {}).forEach(div => {
                        Object.keys(div?.racePositions || {}).forEach(n => suma(n));
                        Object.keys(div?.racePoints || {}).forEach(n => suma(n));
                    });
                });
                carreras.push(...nombresPorCarrera(tracks));
            }

            // Los eventos aportan sus propios pilotos: hay quien solo corre eventos.
            const eventos = await FirebaseService.getEvents().catch(() => []);
            eventos.forEach(ev => {
                (ev.participants || []).forEach(p => [p.gt7Id, p.psnId, p.name].forEach(n => suma(n)));
                (ev.waitlist || []).forEach(p => [p.gt7Id, p.psnId].forEach(n => suma(n)));
                (ev.results || []).forEach(r => [r.driverName, r.psnId].forEach(n => suma(n)));
            });

            setDatos({ apariciones, carreras });
        } catch (e) {
            console.error('Error cargando identidades:', e);
            setError('No se pudieron cargar los datos: ' + e.message);
        } finally {
            setLoading(false);
        }
    };

    const indice = useMemo(() => indiceDeFusiones(identities), [identities]);

    /** Nombres que ya pertenecen a una fusión, también con otras mayúsculas. */
    const yaFusionados = useMemo(
        () => new Set(Object.keys(datos.apariciones).filter(n => indice.has(claveNombre(n)))),
        [datos.apariciones, indice]
    );

    const paresDescartados = useMemo(() => paresDescartadosDesde(dismissals), [dismissals]);

    const candidatos = useMemo(() => {
        const nombres = Object.keys(datos.apariciones);
        const grupos = agruparCandidatos(nombres, { yaFusionados, paresDescartados });
        const peso = g => g.reduce((a, n) => a + (datos.apariciones[n] || 0), 0);
        return grupos
            .map(g => [...g].sort((a, b) => (datos.apariciones[b] || 0) - (datos.apariciones[a] || 0)))
            .sort((a, b) => peso(b) - peso(a))
            .map(nombres => ({ nombres, conflicto: conflictosDeGrupo(nombres, datos.carreras).length > 0 }));
    }, [datos, yaFusionados, paresDescartados]);

    const candidatosVisibles = useMemo(
        () => candidatos.filter(g => g.nombres.some(n => coincide(n, busqueda))),
        [candidatos, busqueda]
    );
    const fusionesVisibles = useMemo(
        () => filtrarFusiones(identities, busqueda, orden, datos.apariciones),
        [identities, busqueda, orden, datos.apariciones]
    );
    const descartesVisibles = useMemo(
        () => dismissals.filter(d => (d.names || []).some(n => coincide(n, busqueda))),
        [dismissals, busqueda]
    );

    /** Nombres sin fusionar ni proponer que coinciden con la búsqueda. */
    const sueltos = useMemo(() => {
        if (textoBusqueda(busqueda).length < 2) return [];
        const propuestos = new Set(candidatos.flatMap(g => g.nombres));
        return Object.keys(datos.apariciones)
            .filter(n => !yaFusionados.has(n) && !propuestos.has(n) && coincide(n, busqueda))
            .sort((a, b) => (datos.apariciones[b] || 0) - (datos.apariciones[a] || 0));
    }, [busqueda, datos.apariciones, yaFusionados, candidatos]);

    const pestanas = [
        { id: 'fusionados', texto: 'Fusionados', n: fusionesVisibles.length },
        { id: 'revisar', texto: 'Por revisar', n: candidatosVisibles.length + sueltos.length },
        { id: 'descartados', texto: 'Descartados', n: descartesVisibles.length },
    ];

    // ── Panel ──
    const huella = (b) => JSON.stringify([[...b.incluidos].sort(), b.canonical.trim(), b.nota.trim()]);
    const abrir = (datosPanel) => {
        if (borrador && huella(borrador) !== borrador.inicial
            && !confirm('Hay cambios sin guardar en la fusión abierta. ¿Descartarlos?')) return;
        const nuevo = { id: null, nota: '', canonicalEditado: false, incluidos: datosPanel.nombres, ...datosPanel };
        setBorrador({ ...nuevo, inicial: huella(nuevo) });
        setErrorPanel('');
        // En pantallas estrechas el panel va encima de la lista
        requestAnimationFrame(() => {
            if (window.innerWidth < 1280) panelRef.current?.scrollIntoView({ block: 'start' });
        });
    };
    const abrirFusion = (ident) => abrir({
        id: ident.id,
        nombres: [ident.canonical, ...(ident.aliases || [])],
        canonical: ident.canonical,
        canonicalEditado: true,
        nota: ident.note || '',
    });
    // Se propone el nombre más frecuente, que va primero
    const abrirNombres = (nombres) => abrir({ nombres, canonical: nombres[0] });
    const cerrarPanel = () => { setBorrador(null); setErrorPanel(''); };
    const cancelar = () => {
        if (huella(borrador) !== borrador.inicial && !confirm('¿Descartar los cambios sin guardar?')) return;
        cerrarPanel();
    };
    const cambiar = (cambios) => setBorrador(prev => {
        const b = { ...prev, ...cambios };
        // Sin nombre elegido a mano, no se queda uno que se acaba de desmarcar
        if (!b.canonicalEditado && b.incluidos.length > 0 && !b.incluidos.includes(b.canonical)) b.canonical = b.incluidos[0];
        return b;
    });

    const conflictos = useMemo(
        () => (borrador?.incluidos.length > 1 ? conflictosDeGrupo(borrador.incluidos, datos.carreras) : []),
        [borrador?.incluidos, datos.carreras]
    );

    const guardar = async () => {
        setErrorPanel('');
        if (conflictos.length > 0) {
            const detalle = conflictos.map(c => `"${c.a}" y "${c.b}" (${c.veces} carrera/s)`).join('\n');
            if (!confirm(
                `⚠️ Estos nombres puntuaron en la MISMA carrera, así que casi con seguridad son personas distintas:\n\n${detalle}\n\n¿Fusionarlos de todas formas?`
            )) return;
        }
        const nombre = borrador.canonical.trim();
        try {
            setGuardando(true);
            await FirebaseService.savePilotIdentity(
                {
                    id: borrador.id || undefined,
                    canonical: nombre,
                    aliases: borrador.incluidos.filter(n => n !== nombre),
                    note: borrador.nota,
                },
                currentUser?.email || ''
            );
            cerrarPanel();
            setAviso(`Guardado: ${nombre}. En la web puede tardar hasta 30 minutos en verse.`);
            await refrescar();
        } catch (e) {
            setErrorPanel(e.message);
        } finally {
            setGuardando(false);
        }
    };

    const deshacer = async () => {
        const ident = identities.find(i => i.id === borrador.id);
        if (!ident || !confirm(`¿Deshacer la fusión de "${ident.canonical}"?\n\nLos nombres volverán a mostrarse por separado. No se toca ningún dato histórico.`)) return;
        try {
            setGuardando(true);
            await FirebaseService.deletePilotIdentity(ident.id);
            // El panel se cierra siempre: guardar después resucitaría el documento borrado
            cerrarPanel();
            setAviso(`Fusión de ${ident.canonical} deshecha.`);
            await refrescar();
        } catch (e) {
            setErrorPanel('No se pudo deshacer: ' + e.message);
        } finally {
            setGuardando(false);
        }
    };

    /** "No son el mismo piloto": deja de proponerse este grupo. */
    const descartar = async (nombres) => {
        setError('');
        try {
            const res = await FirebaseService.dismissPilotGroup(nombres, currentUser?.email || '');
            setAviso(res.yaCubierto
                ? 'Estos nombres ya estaban descartados dentro de otro grupo más amplio.'
                : 'Descartado. Puedes recuperarlo en la pestaña «Descartados».');
            if (borrador && !borrador.id && borrador.nombres.join('|') === nombres.join('|')) cerrarPanel();
            await refrescar();
        } catch (e) {
            setError('No se pudo descartar: ' + e.message);
        }
    };

    const recuperarDescarte = async (d) => {
        setError('');
        try {
            await FirebaseService.deletePilotDismissal(d.id);
            setAviso('Recuperado: vuelve a «Por revisar».');
            await refrescar();
        } catch (e) {
            setError('No se pudo recuperar: ' + e.message);
        }
    };

    if (authLoading) return <div className="p-8 text-gray-400 text-sm">Cargando…</div>;
    if (!currentUser || !isPlatformOwner()) {
        return <div className="p-8 text-gray-400 text-sm">Acceso denegado. Esta sección solo la administra el Administrador de Plataforma.</div>;
    }
    if (loading) return <LoadingSkeleton variant="page" message="Analizando nombres de piloto..." />;

    const buscando = !!textoBusqueda(busqueda);
    const actual = pestanas.find(p => p.id === pestana);
    const tarjeta = 'bg-white/5 border border-white/10 rounded-xl';

    return (
        <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-800 p-4 sm:p-8">
            <div className="max-w-7xl mx-auto">
                <div className="mb-6">
                    <h1 className="text-2xl sm:text-3xl lg:text-4xl font-bold text-white">🧬 Identidades de Piloto</h1>
                    <p className="text-gray-300 text-sm sm:text-base mt-2 max-w-3xl">
                        Une los distintos nombres de un mismo piloto. Nada se fusiona solo, los datos guardados no cambian y siempre se puede deshacer.
                    </p>
                </div>

                {error && (
                    <p role="alert" className="mb-4 bg-red-500/10 border border-red-400/30 text-red-200 rounded-lg px-4 py-3 text-sm">{error}</p>
                )}
                <div role="status" aria-live="polite">
                    {aviso && <p className="mb-4 bg-green-500/15 border border-green-400/40 text-green-100 rounded-lg px-4 py-3 text-sm">✅ {aviso}</p>}
                </div>

                <div className="grid xl:grid-cols-5 gap-6 items-start">
                    {/* ── Panel: a la derecha y siempre a la vista en escritorio; arriba en móvil ── */}
                    <div ref={panelRef} className="xl:col-span-2 xl:order-2 xl:sticky xl:top-4 xl:max-h-[calc(100vh-2rem)] xl:overflow-y-auto scroll-mt-4" style={{ scrollbarWidth: 'thin', scrollbarColor: '#64748b transparent' }}>
                        {borrador ? (
                            <PanelFusion key={borrador.id || borrador.nombres[0]} borrador={borrador} apariciones={datos.apariciones} indice={indice}
                                conflictos={conflictos} guardando={guardando} error={errorPanel}
                                onCambiar={cambiar} onGuardar={guardar} onCancelar={cancelar} onDeshacer={deshacer} onAbrirFusion={abrirFusion} />
                        ) : (
                            <div className={`${tarjeta} hidden xl:block p-8 text-center text-gray-300 text-sm`}>
                                Elige un piloto de la lista para ver y cambiar sus nombres.
                            </div>
                        )}
                    </div>

                    {/* ── Buscador y listas ── */}
                    <div className="xl:col-span-3 xl:order-1 min-w-0">
                        <label htmlFor="buscar-piloto" className="block text-sm font-medium text-gray-200 mb-2">Buscar piloto por cualquiera de sus nombres</label>
                        <div className="relative mb-4">
                            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"
                                className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-300 pointer-events-none">
                                <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
                            </svg>
                            <input id="buscar-piloto" type="text" value={busqueda} autoComplete="off" spellCheck={false}
                                onChange={e => setBusqueda(e.target.value)}
                                onKeyDown={e => { if (e.key === 'Escape') setBusqueda(''); }}
                                placeholder="GT7 ID actual, antiguo o PSN"
                                className="w-full min-h-[48px] pl-12 pr-12 bg-white/10 border border-white/30 rounded-lg text-white text-base placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-orange-500" />
                            {busqueda && (
                                <button type="button" onClick={() => setBusqueda('')} aria-label="Borrar la búsqueda"
                                    className="absolute right-0 top-0 w-12 h-12 text-gray-300 hover:text-white">✕</button>
                            )}
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                            <div className="flex flex-wrap gap-2" role="group" aria-label="Qué mostrar">
                                {pestanas.map(p => (
                                    <button key={p.id} type="button" aria-pressed={pestana === p.id} onClick={() => setPestana(p.id)}
                                        className={`min-h-[44px] px-4 rounded-lg text-sm font-semibold transition-colors ${pestana === p.id
                                            ? 'bg-orange-700 text-white' : 'bg-white/10 text-gray-200 hover:bg-white/20'} ${buscando && p.n === 0 ? 'opacity-60' : ''}`}>
                                        {p.texto} <span className="font-normal">({p.n})</span>
                                    </button>
                                ))}
                            </div>
                            {pestana === 'fusionados' && (
                                <label className="flex items-center gap-2 text-sm text-gray-300">
                                    Ordenar
                                    <select value={orden} onChange={e => setOrden(e.target.value)}
                                        className="min-h-[44px] bg-slate-800 border border-white/30 rounded-lg px-3 text-white focus:outline-none focus:ring-2 focus:ring-orange-500">
                                        {ORDENES.map(([v, texto]) => <option key={v} value={v}>{texto}</option>)}
                                    </select>
                                </label>
                            )}
                        </div>

                        {actual.n === 0 && (
                            <div className={`${tarjeta} p-6 text-center text-gray-300 text-sm space-y-3`}>
                                <p>{buscando ? <>Nada con &ldquo;{busqueda.trim()}&rdquo; en «{actual.texto}».</> : 'No hay nada aquí.'}</p>
                                {buscando && pestanas.filter(p => p.n > 0).map(p => (
                                    <button key={p.id} type="button" onClick={() => setPestana(p.id)}
                                        className="min-h-[44px] px-4 mx-1 rounded-lg bg-white/10 hover:bg-white/20 text-white font-semibold transition-colors">
                                        Ver {p.n} en «{p.texto}»
                                    </button>
                                ))}
                                {buscando && pestanas.every(p => p.n === 0) && <p className="text-gray-400">Prueba con menos letras o con su PSN.</p>}
                            </div>
                        )}

                        {pestana === 'fusionados' && (
                            <ul className="space-y-2">
                                {fusionesVisibles.map(ident => (
                                    <li key={ident.id}>
                                        <button type="button" onClick={() => abrirFusion(ident)} aria-current={borrador?.id === ident.id || undefined}
                                            className={`w-full text-left rounded-xl border p-4 transition-colors ${borrador?.id === ident.id
                                                ? 'bg-orange-500/20 border-orange-400 ring-2 ring-orange-400' : 'bg-white/5 border-white/10 hover:bg-white/10 hover:border-white/30'}`}>
                                            <span className="flex items-baseline justify-between gap-3">
                                                <span className="text-white font-semibold break-all"><Resaltado texto={ident.canonical} busqueda={busqueda} /></span>
                                                <span className="text-orange-300 text-sm flex-shrink-0">{borrador?.id === ident.id ? 'Editando' : 'Editar'}</span>
                                            </span>
                                            <span className="flex flex-wrap gap-2 mt-2">
                                                {(ident.aliases || []).map(a => (
                                                    <span key={a} className="text-sm bg-white/10 text-gray-200 px-2 py-0.5 rounded break-all"><Resaltado texto={a} busqueda={busqueda} /></span>
                                                ))}
                                            </span>
                                            <span className="block text-gray-400 text-xs mt-2">
                                                {[fechaCorta(ident.mergedAt) && `Modificada el ${fechaCorta(ident.mergedAt)}`, ident.note].filter(Boolean).join(' · ')}
                                            </span>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        )}

                        {pestana === 'revisar' && (
                            <div className="space-y-3">
                                {sueltos.length > 0 && (
                                    <div className={`${tarjeta} p-4`}>
                                        <p className="text-sm text-gray-200 mb-3"><strong className="text-white">Nombres sin fusionar ({sueltos.length})</strong> · pulsa uno para empezar y añade el resto en el panel.</p>
                                        <div className="flex flex-wrap gap-2">
                                            {sueltos.slice(0, 60).map(n => (
                                                <button key={n} type="button" onClick={() => abrirNombres([n])}
                                                    className="min-h-[40px] text-sm px-3 rounded-lg bg-white/10 text-gray-100 hover:bg-white/20 transition-colors break-all">
                                                    <Resaltado texto={n} busqueda={busqueda} /> <span className="text-gray-400">({datos.apariciones[n]})</span>
                                                </button>
                                            ))}
                                        </div>
                                        {sueltos.length > 60 && <p className="text-xs text-gray-400 mt-2">Se muestran 60: escribe algo más para afinar.</p>}
                                    </div>
                                )}
                                {candidatosVisibles.map(({ nombres, conflicto }) => (
                                    <div key={nombres.join('|')} className={`bg-white/5 border rounded-xl p-4 ${conflicto ? 'border-red-400/50' : 'border-white/10'}`}>
                                        {conflicto && <p className="text-xs text-red-200 mb-2">⚠️ Coincidieron en carrera: probablemente son personas distintas</p>}
                                        <div className="flex flex-wrap gap-2">
                                            {nombres.map(n => (
                                                <span key={n} className="text-sm bg-white/10 text-gray-100 px-2 py-1 rounded break-all">
                                                    <Resaltado texto={n} busqueda={busqueda} /> <span className="text-gray-400">({datos.apariciones[n]})</span>
                                                </span>
                                            ))}
                                        </div>
                                        <div className="flex flex-wrap gap-2 mt-3">
                                            <button type="button" onClick={() => abrirNombres(nombres)}
                                                className="min-h-[44px] px-4 rounded-lg bg-orange-700 hover:bg-orange-800 text-white text-sm font-semibold transition-colors">Revisar y fusionar</button>
                                            <button type="button" onClick={() => descartar(nombres)}
                                                className="min-h-[44px] px-4 rounded-lg text-sm text-gray-200 hover:bg-white/10 transition-colors">No son el mismo piloto</button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        {pestana === 'descartados' && descartesVisibles.length > 0 && (
                            <>
                                <p className="text-sm text-gray-300 mb-3">Marcados como personas distintas: no vuelven a proponerse.</p>
                                <ul className="space-y-2">
                                    {descartesVisibles.map(d => (
                                        <li key={d.id} className={`${tarjeta} p-3 flex items-center justify-between gap-3`}>
                                            <span className="text-gray-100 text-sm min-w-0 break-all">{(d.names || []).join(' · ')}</span>
                                            <button type="button" onClick={() => recuperarDescarte(d)}
                                                className="min-h-[44px] px-4 bg-white/10 text-gray-100 hover:bg-white/20 rounded-lg text-sm transition-colors flex-shrink-0">Recuperar</button>
                                        </li>
                                    ))}
                                </ul>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </div>
    );
}

/** Resalta un nombre cuando coincide con la búsqueda, para ver cuál de los alias la cumple. */
function Resaltado({ texto, busqueda }) {
    if (!textoBusqueda(busqueda) || !coincide(texto, busqueda)) return texto;
    return <mark className="bg-amber-300 text-slate-900 rounded px-1">{texto}</mark>;
}
