"use client";

import ModalPortal from '../common/ModalPortal';
import { useState, useMemo, useEffect } from 'react';
import { FirebaseService } from '../../services/firebaseService';
import { DEFAULT_DIVISION_COLORS } from '../../utils/constants';
import { hoyEnEspana, localRaceTime, getPreQualySessions, finSesionPreQualy, formatDateFull, formatTimeWindow } from '../../utils/dateUtils';
import { textoSinTiempoWhatsApp } from '../../utils/preQualy';
import { repartirPorPreQualy, cuposTotales } from '../../utils/divisionAssignment';
import { calculateAdvancedStandings } from '../../utils/standingsCalculator';
import { repartirNuevaEdicion } from '../../utils/newEdition';
import { configRotacion, proximaRotacion, MODOS_ROTACION, PLAZO_RECLAMACIONES_HORAS } from '../../utils/divisionRotation';

/** Convierte "M:SS.mmm" o "SS.mmm" a milisegundos para comparación correcta de tiempos */
function parseTimeToMs(str) {
    if (!str) return Infinity;
    const parts = str.trim().split(':');
    if (parts.length === 2) {
        const mins = parseInt(parts[0], 10) || 0;
        const secs = parseFloat(parts[1]) || 0;
        return mins * 60000 + Math.round(secs * 1000);
    }
    return Math.round((parseFloat(parts[0]) || 0) * 1000);
}

export default function DivisionsTab({
    championshipId,
    championship,
    divisions,
    teams,
    tracks = [],
    penalties = [],
    registrations = [],
    onUpdate
}) {
    const [creating, setCreating] = useState(false);
    // El alta pedía solo el nombre y rellenaba el resto con valores por
    // defecto, así que había que crear la división y volver a abrirla para
    // configurarla. Mismos campos que el panel de edición.
    const emptyDivision = () => ({
        name: '',
        color: DEFAULT_DIVISION_COLORS[divisions.length % DEFAULT_DIVISION_COLORS.length],
        maxDrivers: championship?.divisionsConfig?.maxDriversPerDivision || 15,
        casterName: '',
        hostName: '',
        streamUrl: '',
        hour: '22:30',
    });
    const [newDiv, setNewDiv] = useState(emptyDivision);
    const setNewDivField = (campo, valor) => setNewDiv(prev => ({ ...prev, [campo]: valor }));
    const [saving, setSaving] = useState(false);
    const [savingTimes, setSavingTimes] = useState(false);
    const [editingDiv, setEditingDiv] = useState(null);
    const [showPromotions, setShowPromotions] = useState(false);
    const [promotionPreview, setPromotionPreview] = useState(null);
    const [showPreQualyModal, setShowPreQualyModal] = useState(false);
    const [preQualyAssignPreview, setPreQualyAssignPreview] = useState([]);
    // El mismo modal sirve para el reparto por Pre-Qualy y para el de una
    // nueva edición (veteranos por ascenso/descenso + nuevos por tiempo).
    const [tituloReparto, setTituloReparto] = useState('🏁 Auto-asignar por Pre-Qualy');

    // Estado local de tiempos Pre-Qualy: driverName → time
    const [pqTimes, setPqTimes] = useState(() => {
        const map = {};
        (championship?.preQualy?.results || []).forEach(r => {
            if (r.driverName) map[r.driverName] = r.time || '';
        });
        return map;
    });

    // Snapshot inicial para detectar cambios pendientes
    const [pqTimesSnapshot, setPqTimesSnapshot] = useState(() => {
        const map = {};
        (championship?.preQualy?.results || []).forEach(r => {
            if (r.driverName) map[r.driverName] = r.time || '';
        });
        return map;
    });

    // Tiempos guardados que cambian fuera de esta tabla (al corregir un
    // inscrito, o desde el panel): se recargan si no hay cambios pendientes.
    // Antes se quedaban las claves viejas en memoria y al guardar volvían.
    useEffect(() => {
        const map = {};
        (championship?.preQualy?.results || []).forEach(r => {
            if (r.driverName) map[r.driverName] = r.time || '';
        });
        setPqTimes(prev => (JSON.stringify(prev) === JSON.stringify(pqTimesSnapshot) ? map : prev));
        setPqTimesSnapshot(map);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [championship?.preQualy?.results]);

    // ── Datos derivados ──────────────────────────────────────────

    const approvedRegs = useMemo(
        () => registrations.filter(r => r.status === 'approved'),
        [registrations]
    );

    // driverName → { gt7Id, psnId }
    const regMap = useMemo(() => {
        const map = {};
        approvedRegs.forEach(r => {
            const key = r.name || r.psnId || r.gt7Id || '';
            if (key) map[key] = { gt7Id: r.gt7Id || '', psnId: r.psnId || '' };
        });
        return map;
    }, [approvedRegs]);

    // driverName → divId
    const divisionMap = useMemo(() => {
        const map = {};
        divisions.forEach(div => {
            (div.drivers || []).forEach(name => { map[name] = div.id; });
        });
        return map;
    }, [divisions]);

    const assignedCount = useMemo(() => {
        const s = new Set();
        divisions.forEach(div => (div.drivers || []).forEach(d => s.add(d)));
        return s.size;
    }, [divisions]);

    const pqTimesHaveChanges = useMemo(() => {
        const keys = new Set([...Object.keys(pqTimes), ...Object.keys(pqTimesSnapshot)]);
        for (const k of keys) {
            if ((pqTimes[k] || '') !== (pqTimesSnapshot[k] || '')) return true;
        }
        return false;
    }, [pqTimes, pqTimesSnapshot]);

    // Pilotos con tiempo registrado, ordenados fastest first (para modal Pre-Qualy)
    const classifiedByTime = useMemo(() => {
        return approvedRegs
            .map(r => {
                const name = r.name || r.psnId || r.gt7Id || '';
                return { driverName: name, time: pqTimes[name] || '', gt7Id: r.gt7Id || '' };
            })
            .filter(r => r.time)
            .sort((a, b) => parseTimeToMs(a.time) - parseTimeToMs(b.time));
    }, [approvedRegs, pqTimes]);

    // Inscritos aprobados sin tiempo de Pre-Qualy (los que ve el admin en la tabla)
    const sinTiempo = useMemo(
        () => approvedRegs.filter(r => !pqTimes[r.name || r.psnId || r.gt7Id || '']),
        [approvedRegs, pqTimes]
    );
    const [copiadoSinTiempo, setCopiadoSinTiempo] = useState('');
    const copiarSinTiempo = async () => {
        const ahora = new Date();
        const sesiones = getPreQualySessions(championship)
            .filter(se => ahora < finSesionPreQualy(se))
            .map(se => `${formatDateFull(se.date)} ${formatTimeWindow(se)}`);
        try {
            await navigator.clipboard.writeText(textoSinTiempoWhatsApp({
                campeonato: championship?.name || '',
                pilotos: sinTiempo.map(r => ({ gt7Id: r.gt7Id, psnId: r.psnId, nombre: r.name })),
                sesiones,
            }));
            setCopiadoSinTiempo('ok');
        } catch {
            setCopiadoSinTiempo('error');
        }
        setTimeout(() => setCopiadoSinTiempo(''), 2500);
    };

    // ── Handlers ───────────────────────────────────────────────

    const handleCreateDivision = async () => {
        if (!newDiv.name.trim()) return;
        setSaving(true);
        try {
            const order = divisions.length + 1;
            await FirebaseService.createDivision(championshipId, {
                ...newDiv,
                name: newDiv.name.trim(),
                maxDrivers: parseInt(newDiv.maxDrivers) || 15,
                order,
                drivers: [],
            });
            setNewDiv(emptyDivision());
            setCreating(false);
            await onUpdate();
        } catch (error) {
            console.error('Error creando división:', error);
            alert('Error al crear la división');
        } finally {
            setSaving(false);
        }
    };

    // Eliminar división
    const handleDeleteDivision = async (divId, divName) => {
        if (!confirm(`¿Eliminar la división "${divName}"? Los pilotos quedarán sin asignar.`)) return;
        try {
            await FirebaseService.deleteDivision(championshipId, divId);
            await onUpdate();
        } catch (error) {
            console.error('Error eliminando división:', error);
        }
    };

    // Asignar piloto a división
    const handleAssignDriver = async (divId, driverName) => {
        const division = divisions.find(d => d.id === divId);
        if (!division) return;
        const updatedDrivers = [...(division.drivers || []), driverName];
        try {
            await FirebaseService.updateDivision(championshipId, divId, { drivers: updatedDrivers });
            await onUpdate();
        } catch (error) {
            console.error('Error asignando piloto:', error);
        }
    };

    // Remover piloto de división
    const handleRemoveDriver = async (divId, driverName) => {
        const division = divisions.find(d => d.id === divId);
        if (!division) return;
        const updatedDrivers = (division.drivers || []).filter(d => d !== driverName);
        try {
            await FirebaseService.updateDivision(championshipId, divId, { drivers: updatedDrivers });
            await onUpdate();
        } catch (error) {
            console.error('Error removiendo piloto:', error);
        }
    };

    // Cambia la división de un piloto desde la tabla global (inmediato)
    const handleChangeDriverDivision = async (driverName, newDivId) => {
        const currentDivId = divisionMap[driverName];
        if (currentDivId === (newDivId || undefined)) return;
        try {
            if (currentDivId && !newDivId) {
                // Quitar de su división
                await handleRemoveDriver(currentDivId, driverName);
            } else if (!currentDivId && newDivId) {
                // Asignar a nueva división
                await handleAssignDriver(newDivId, driverName);
            } else if (currentDivId && newDivId) {
                // Mover de división a división
                const fromDiv = divisions.find(d => d.id === currentDivId);
                const toDiv = divisions.find(d => d.id === newDivId);
                if (!fromDiv || !toDiv) return;
                await FirebaseService.updateDivision(championshipId, currentDivId, {
                    drivers: (fromDiv.drivers || []).filter(d => d !== driverName)
                });
                await FirebaseService.updateDivision(championshipId, newDivId, {
                    drivers: [...(toDiv.drivers || []), driverName]
                });
                await onUpdate();
            }
        } catch (error) {
            console.error('Error cambiando división:', error);
        }
    };

    const handleMoveDriver = async (driverName, fromDivId, toDivId) => {
        if (fromDivId === toDivId) return;
        try {
            const fromDiv = divisions.find(d => d.id === fromDivId);
            const toDiv = divisions.find(d => d.id === toDivId);
            if (!fromDiv || !toDiv) return;
            await FirebaseService.updateDivision(championshipId, fromDivId, {
                drivers: (fromDiv.drivers || []).filter(d => d !== driverName)
            });
            await FirebaseService.updateDivision(championshipId, toDivId, {
                drivers: [...(toDiv.drivers || []), driverName]
            });
            await onUpdate();
        } catch (error) {
            console.error('Error moviendo piloto:', error);
        }
    };

    const handleUpdateDivField = async (divId, field, value) => {
        try {
            await FirebaseService.updateDivision(championshipId, divId, { [field]: value });
            await onUpdate();
        } catch (error) {
            console.error('Error actualizando división:', error);
        }
    };

    // Guardar tiempos Pre-Qualy desde la tabla global
    const handleSavePqTimes = async () => {
        setSavingTimes(true);
        try {
            const existingResults = championship?.preQualy?.results || [];
            const allNames = new Set([
                ...Object.keys(pqTimes),
                ...existingResults.map(r => r.driverName)
            ]);
            const results = [...allNames]
                .filter(name => pqTimes[name])
                .map(name => {
                    const existing = existingResults.find(r => r.driverName === name);
                    return {
                        driverName: name,
                        gt7Id: regMap[name]?.gt7Id || existing?.gt7Id || '',
                        time: pqTimes[name],
                        classified: existing?.classified !== undefined ? existing.classified : true,
                        // El tiempo heredado de la edición anterior sigue
                        // marcado mientras nadie lo cambie.
                        ...(existing?.fromPreviousEdition && existing.time === pqTimes[name] ? { fromPreviousEdition: true } : {}),
                    };
                })
                .sort((a, b) => parseTimeToMs(a.time) - parseTimeToMs(b.time));
            await FirebaseService.savePreQualyResults(championshipId, results);
            await onUpdate();
        } catch (error) {
            console.error('Error guardando tiempos:', error);
            alert('Error al guardar tiempos: ' + error.message);
        } finally {
            setSavingTimes(false);
        }
    };

    // Abrir modal de auto-asignación por Pre-Qualy
    const handleOpenPreQualyAssign = () => {
        if (classifiedByTime.length === 0) {
            alert('No hay pilotos con tiempo registrado. Ingresa los tiempos primero y guárdalos.');
            return;
        }
        if (divisions.length === 0) {
            alert('Primero crea al menos una división.');
            return;
        }
        // El reparto respeta los cupos de cada división: con 33 clasificados y
        // dos salas de 15, entran 15 y 15 y los 3 últimos quedan sin asignar,
        // en vez de meter 17 y 16 en salas que no admiten tantos.
        const sortedDivs = [...divisions].sort((a, b) => a.order - b.order);
        setTituloReparto('🏁 Auto-asignar por Pre-Qualy');
        setPreQualyAssignPreview(repartirPorPreQualy(
            classifiedByTime.map(r => ({ driverName: r.driverName, time: r.time })),
            sortedDivs
        ));
        setShowPreQualyModal(true);
    };

    // Nueva edición: veteranos confirmados a la división que les toca por su
    // ascenso/descenso, huecos cubiertos con los mejores de la de abajo y los
    // nuevos, por tiempo de Pre-Qualy, en lo que quede, con las salas
    // equilibradas (utils/newEdition.js → repartirNuevaEdicion).
    const nombreReg = (r) => r.name || r.psnId || r.gt7Id || '';
    const veteranosSinAplicar = registrations.filter(r => r.carryover && r.status === 'pending').length;
    const handleOpenRepartoEdicion = () => {
        if (divisions.length === 0) { alert('Primero crea al menos una división.'); return; }
        const sortedDivs = [...divisions].sort((a, b) => a.order - b.order);
        const veteranos = approvedRegs.filter(r => r.carryover).map(r => ({
            driverName: nombreReg(r),
            divisionIndex: r.carryover.divisionIndex,
            divisionName: r.carryover.divisionName,
            position: r.carryover.position,
            movement: r.carryover.movement,
        }));
        // El tiempo puede estar guardado con el GT7 ID y la sala usar el PSN
        const tiempoDe = (r) => pqTimes[nombreReg(r)] || pqTimes[r.gt7Id] || pqTimes[r.psnId]
            || (championship?.preQualy?.results || []).find(x => x.gt7Id && x.gt7Id === r.gt7Id)?.time || '';
        const nuevos = approvedRegs.filter(r => !r.carryover).map(r => ({ driverName: nombreReg(r), time: tiempoDe(r) }));
        const filas = repartirNuevaEdicion(veteranos, nuevos, sortedDivs, parseTimeToMs);
        setTituloReparto('🔁 Reparto de la nueva edición');
        setPreQualyAssignPreview(filas.map(f => ({
            driverName: f.driverName,
            time: `${f.detalle}${f.excedeCupo ? ' · ⚠️ supera el cupo' : ''}`,
            divId: f.divId,
        })));
        setShowPreQualyModal(true);
    };

    // Confirmar asignación desde modal Pre-Qualy
    const handleConfirmPreQualyAssign = async () => {
        setSaving(true);
        try {
            // Se reconstruyen TODAS las divisiones, no solo las que aparecen en
            // el preview: un piloto que queda sin asignar tiene que salir de la
            // división en la que estuviera, y si solo se tocaran las divisiones
            // implicadas se quedaría donde estaba.
            const enPreview = new Set(preQualyAssignPreview.map(p => p.driverName));
            const divDriversMap = {};
            divisions.forEach(div => {
                divDriversMap[div.id] = (div.drivers || []).filter(d => !enPreview.has(d));
            });
            preQualyAssignPreview.forEach(p => {
                if (p.divId && divDriversMap[p.divId]) divDriversMap[p.divId].push(p.driverName);
            });
            for (const [divId, drivers] of Object.entries(divDriversMap)) {
                const previos = divisions.find(d => d.id === divId)?.drivers || [];
                const igual = previos.length === drivers.length
                    && previos.every((n, i) => n === drivers[i]);
                if (igual) continue;   // sin cambios: no se escribe
                await FirebaseService.updateDivision(championshipId, divId, { drivers });
            }
            setShowPreQualyModal(false);
            setPreQualyAssignPreview([]);
            await onUpdate();
        } catch (error) {
            console.error('Error asignando desde Pre-Qualy:', error);
            alert('Error al asignar: ' + error.message);
        } finally {
            setSaving(false);
        }
    };

    const handleGeneratePromotions = (standings) => {
        if (!standings || divisions.length < 2) return;
        const promoCount = championship?.divisionsConfig?.promotionCount ?? 5;
        const releCount = championship?.divisionsConfig?.relegationCount ?? 5;
        const sorted = [...divisions].sort((a, b) => a.order - b.order);
        const preview = [];
        for (let i = 0; i < sorted.length; i++) {
            const div = sorted[i];
            const divStandings = standings[div.id] || [];
            if (i < sorted.length - 1 && divStandings.length > releCount) {
                divStandings.slice(-releCount).forEach(d => {
                    preview.push({ driver: d.name, from: div.name, fromId: div.id, to: sorted[i + 1].name, toId: sorted[i + 1].id, type: 'relegation' });
                });
            }
            if (i > 0 && divStandings.length > 0) {
                divStandings.slice(0, promoCount).forEach(d => {
                    preview.push({ driver: d.name, from: div.name, fromId: div.id, to: sorted[i - 1].name, toId: sorted[i - 1].id, type: 'promotion' });
                });
            }
        }
        setPromotionPreview(preview);
        setShowPromotions(true);
    };

    const handleApplyPromotions = async () => {
        if (!promotionPreview || promotionPreview.length === 0) return;
        if (!confirm(`¿Aplicar ${promotionPreview.length} movimientos de ascenso/descenso? Esta acción reorganizará los pilotos entre divisiones.`)) return;
        setSaving(true);
        try {
            const divDriversMap = {};
            divisions.forEach(d => { divDriversMap[d.id] = [...(d.drivers || [])]; });
            const movedDrivers = new Set(promotionPreview.map(p => p.driver));
            Object.keys(divDriversMap).forEach(divId => {
                divDriversMap[divId] = divDriversMap[divId].filter(d => !movedDrivers.has(d));
            });
            promotionPreview.forEach(p => {
                if (divDriversMap[p.toId]) divDriversMap[p.toId].push(p.driver);
            });
            for (const [divId, drivers] of Object.entries(divDriversMap)) {
                const previos = divisions.find(d => d.id === divId)?.drivers || [];
                const igual = previos.length === drivers.length
                    && previos.every((n, i) => n === drivers[i]);
                if (igual) continue;   // sin cambios: no se escribe
                await FirebaseService.updateDivision(championshipId, divId, { drivers });
            }
            setShowPromotions(false);
            setPromotionPreview(null);
            await onUpdate();
            alert('✅ Ascensos/descensos aplicados correctamente');
        } catch (error) {
            console.error('Error aplicando promociones:', error);
            alert('Error al aplicar los movimientos');
        } finally {
            setSaving(false);
        }
    };

    // ── Render ─────────────────────────────────────────────────

    const sortedDivisions = [...divisions].sort((a, b) => a.order - b.order);
    const totalSlots = divisions.reduce((s, d) => s + (d.maxDrivers || 15), 0);

    return (
        <div className="space-y-6">

            {/* ── Header ── */}
            <div className="flex items-center justify-between">
                <div>
                    <h2 className="text-2xl font-bold text-white">🏆 Divisiones del Campeonato</h2>
                    <p className="text-gray-400 text-sm mt-1">
                        {divisions.length} divisiones • {assignedCount}/{approvedRegs.length} pilotos asignados • {totalSlots} cupos totales
                    </p>
                </div>
                <div className="flex gap-2">
                    {championship?.edition && divisions.length > 0 && (
                        <button onClick={handleOpenRepartoEdicion} disabled={saving}
                            title="Veteranos a su división según ascenso/descenso, huecos con los mejores de la sala de abajo y nuevos por tiempo de Pre-Qualy; salas equilibradas"
                            className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
                            🔁 Repartir nueva edición
                        </button>
                    )}
                    {classifiedByTime.length > 0 && divisions.length > 0 && (
                        <button onClick={handleOpenPreQualyAssign} disabled={saving}
                            className="px-4 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
                            🏁 Auto-asignar por Pre-Qualy
                        </button>
                    )}
                    <button onClick={() => setCreating(true)}
                        className="px-4 py-2 bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-700 hover:to-red-700 text-white font-bold rounded-lg transition-all">
                        ➕ Nueva División
                    </button>
                </div>
            </div>

            {/* ── Crear nueva división ── */}
            {creating && (
                <div className="bg-white/5 border border-white/20 rounded-xl p-4 space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Nombre *</label>
                            <input type="text" value={newDiv.name}
                                onChange={(e) => setNewDivField('name', e.target.value)}
                                onKeyDown={(e) => e.key === 'Enter' && handleCreateDivision()}
                                placeholder="Nombre de la división (ej: División A)"
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-orange-500"
                                autoFocus
                            />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Color</label>
                            <input type="color" value={newDiv.color}
                                onChange={(e) => setNewDivField('color', e.target.value)}
                                className="w-full h-10 rounded-lg cursor-pointer bg-transparent" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Max Pilotos</label>
                            <input type="number" min="1" max="30" value={newDiv.maxDrivers}
                                onChange={(e) => setNewDivField('maxDrivers', e.target.value)}
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm" />
                        </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">📺 Caster</label>
                            <input type="text" value={newDiv.casterName}
                                onChange={(e) => setNewDivField('casterName', e.target.value)}
                                placeholder="Nombre del comentarista"
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🎮 Host</label>
                            <input type="text" value={newDiv.hostName}
                                onChange={(e) => setNewDivField('hostName', e.target.value)}
                                placeholder="Nombre del anfitrión"
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🔗 Stream URL</label>
                            <input type="text" value={newDiv.streamUrl}
                                onChange={(e) => setNewDivField('streamUrl', e.target.value)}
                                placeholder="https://..."
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🕐 Hora (España)</label>
                            <input type="time" value={newDiv.hour}
                                onChange={(e) => setNewDivField('hour', e.target.value)}
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm" />
                            <p className="text-gray-500 text-xs mt-1">Hora peninsular española (CET/CEST)</p>
                        </div>
                    </div>
                    <div className="flex flex-wrap gap-3">
                        <button onClick={handleCreateDivision} disabled={saving || !newDiv.name.trim()}
                            className="px-4 py-2 bg-green-600 hover:bg-green-700 text-white rounded-lg disabled:opacity-50">
                            ✓ Crear
                        </button>
                        <button onClick={() => { setCreating(false); setNewDiv(emptyDivision()); }}
                            className="px-4 py-2 bg-gray-600 hover:bg-gray-700 text-white rounded-lg">
                            ✕ Cancelar
                        </button>
                    </div>
                </div>
            )}

            {/* ── Tabla global: todos los inscritos aprobados ── */}
            {approvedRegs.length > 0 ? (
                <div className="bg-white/5 border border-white/10 rounded-xl overflow-hidden">
                    <div className="flex items-center justify-between px-4 py-3 border-b border-white/10">
                        <h3 className="text-white font-semibold text-sm">
                            📋 Pilotos inscritos aprobados
                            <span className="ml-2 text-gray-400 font-normal text-xs">
                                ({approvedRegs.length} en total • {assignedCount} asignados)
                            </span>
                        </h3>
                        <div className="flex flex-wrap items-center gap-2">
                        {sinTiempo.length > 0 && (
                            <button type="button" onClick={copiarSinTiempo}
                                title="Copia la lista de inscritos sin tiempo para preguntarles por WhatsApp si lo harán"
                                className="px-3 py-1.5 bg-white/10 hover:bg-white/20 border border-white/20 text-white text-xs rounded-lg font-medium transition-colors">
                                {copiadoSinTiempo === 'ok' ? '✅ Copiado, pégalo en WhatsApp'
                                    : copiadoSinTiempo === 'error' ? '⚠️ No se pudo copiar'
                                        : `📋 Sin tiempo (${sinTiempo.length}) · Copiar para WhatsApp`}
                            </button>
                        )}
                        {pqTimesHaveChanges && (
                            <button onClick={handleSavePqTimes} disabled={savingTimes}
                                className="px-3 py-1.5 bg-green-600 hover:bg-green-700 text-white text-xs rounded-lg font-medium disabled:opacity-50 transition-colors">
                                {savingTimes ? '⏳ Guardando...' : '💾 Guardar tiempos Pre-Qualy'}
                            </button>
                        )}
                        </div>
                    </div>
                    <div className="overflow-x-auto">
                        <table className="w-full text-sm">
                            <thead>
                                <tr className="text-left text-xs text-gray-400 border-b border-white/10 bg-white/5">
                                    <th className="px-4 py-2.5 font-medium w-8">#</th>
                                    <th className="px-4 py-2.5 font-medium">GT7 ID</th>
                                    <th className="px-4 py-2.5 font-medium">PSN ID</th>
                                    <th className="px-4 py-2.5 font-medium">⏱ Tiempo Pre-Qualy</th>
                                    <th className="px-4 py-2.5 font-medium">División</th>
                                </tr>
                            </thead>
                            <tbody className="divide-y divide-white/5">
                                {approvedRegs.map((r, idx) => {
                                    const driverName = r.name || r.psnId || r.gt7Id || '';
                                    const currentDivId = divisionMap[driverName] || '';
                                    const currentDiv = divisions.find(d => d.id === currentDivId);
                                    return (
                                        <tr key={r.id} className="hover:bg-white/5 transition-colors">
                                            <td className="px-4 py-2.5 text-gray-500 font-mono text-xs">{idx + 1}</td>
                                            <td className="px-4 py-2.5 text-white font-medium">
                                                {r.gt7Id || <span className="text-gray-600 italic text-xs">—</span>}
                                            </td>
                                            <td className="px-4 py-2.5 text-gray-300">
                                                {r.psnId || <span className="text-gray-600 italic text-xs">—</span>}
                                            </td>
                                            <td className="px-4 py-2.5">
                                                {(() => {
                                                    const previo = (championship?.preQualy?.results || []).find(x => x.driverName === driverName && x.fromPreviousEdition);
                                                    return previo && previo.time === pqTimes[driverName]
                                                        ? <span className="mr-2 text-[11px] text-emerald-300" title="Tiempo de la edición anterior">🔁</span>
                                                        : null;
                                                })()}
                                                <input
                                                    type="text"
                                                    value={pqTimes[driverName] || ''}
                                                    onChange={e => setPqTimes(prev => ({ ...prev, [driverName]: e.target.value }))}
                                                    placeholder="1:23.456"
                                                    className="w-28 px-2 py-1 bg-white/10 border border-white/20 rounded text-yellow-200 text-xs font-mono placeholder-gray-600 focus:outline-none focus:ring-1 focus:ring-yellow-400"
                                                />
                                            </td>
                                            <td className="px-4 py-2.5">
                                                <select
                                                    value={currentDivId}
                                                    onChange={e => handleChangeDriverDivision(driverName, e.target.value)}
                                                    className={`px-2 py-1 rounded text-xs font-medium border focus:outline-none ${currentDiv
                                                        ? 'bg-white/10 border-white/20 text-white'
                                                        : 'bg-yellow-500/10 border-yellow-500/30 text-yellow-300'
                                                        }`}
                                                    style={currentDiv ? { borderLeftColor: currentDiv.color, borderLeftWidth: 3 } : {}}
                                                >
                                                    <option value="" className="bg-slate-800 text-gray-300">Sin división</option>
                                                    {sortedDivisions.map(div => (
                                                        <option key={div.id} value={div.id} className="bg-slate-800">{div.name}</option>
                                                    ))}
                                                </select>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                </div>
            ) : (
                <div className="bg-yellow-500/10 border border-yellow-500/20 rounded-xl p-4 text-yellow-300 text-sm text-center">
                    ⚠️ No hay inscripciones aprobadas aún. Aprueba pilotos en la pestaña <strong>Inscripciones</strong>.
                </div>
            )}

            {/* ── Lista de divisiones ── */}
            {divisions.length === 0 ? (
                <div className="bg-white/5 border border-white/10 rounded-xl p-12 text-center">
                    <div className="text-6xl mb-4">🏆</div>
                    <p className="text-gray-300 text-lg mb-2">No hay divisiones creadas</p>
                    <p className="text-gray-500 text-sm">Crea divisiones para organizar a los pilotos en salas competitivas separadas</p>
                </div>
            ) : (
                <div className="space-y-4">
                    {sortedDivisions.map((division) => (
                        <DivisionCard
                            key={division.id}
                            division={division}
                            divisions={divisions}
                            regMap={regMap}
                            editing={editingDiv === division.id}
                            onEdit={() => setEditingDiv(editingDiv === division.id ? null : division.id)}
                            onRemove={(driver) => handleRemoveDriver(division.id, driver)}
                            onMove={(driver, toDivId) => handleMoveDriver(driver, division.id, toDivId)}
                            onUpdate={(field, value) => handleUpdateDivField(division.id, field, value)}
                            onDelete={() => handleDeleteDivision(division.id, division.name)}
                        />
                    ))}
                </div>
            )}

            {/* ── Rotaciones durante el campeonato ── */}
            {divisions.length >= 2 && <RotacionesPanel championship={championship} tracks={tracks} divisions={divisions} />}

            {/* ── Ascensos/Descensos (solo campeonatos completados) ── */}
            {divisions.length >= 2 && championship?.status === 'completed' && (
                <div className="bg-gradient-to-br from-purple-600/20 to-pink-600/20 border border-purple-500/30 rounded-xl p-6">
                    <div className="flex items-center justify-between">
                        <div>
                            <h3 className="text-white font-bold text-lg">🔄 Ascensos y Descensos</h3>
                            <p className="text-gray-300 text-sm mt-1">
                                Los primeros {championship?.divisionsConfig?.promotionCount ?? 5} suben,
                                los últimos {championship?.divisionsConfig?.relegationCount ?? 5} bajan.
                            </p>
                        </div>
                        <button onClick={() => {
                            const standingsByDiv = {};
                            divisions.forEach(div => {
                                const { driverStandings } = calculateAdvancedStandings(
                                    championship, teams, tracks, penalties,
                                    { divisionDrivers: div.drivers || [] }
                                );
                                standingsByDiv[div.id] = driverStandings;
                            });
                            handleGeneratePromotions(standingsByDiv);
                        }}
                            className="px-6 py-3 bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-700 hover:to-pink-700 text-white font-bold rounded-lg transition-all">
                            📊 Vista Previa
                        </button>
                    </div>
                </div>
            )}

            {/* ── Modal: Auto-asignar por Pre-Qualy ── */}
            {showPreQualyModal && (
                <ModalPortal><div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
                    <div className="bg-gradient-to-br from-slate-800 to-slate-900 border border-white/30 rounded-xl p-6 w-full max-w-2xl max-h-[85vh] flex flex-col">
                        <div className="flex items-center justify-between mb-4 flex-shrink-0">
                            <div>
                                <h3 className="text-xl font-bold text-white">{tituloReparto}</h3>
                                <p className="text-gray-400 text-sm mt-0.5">
                                    {preQualyAssignPreview.length} pilotos · {cuposTotales(sortedDivisions)} cupos
                                    {preQualyAssignPreview.filter(p => !p.divId).length > 0 && (
                                        <span className="text-orange-400">
                                            {' '}· {preQualyAssignPreview.filter(p => !p.divId).length} sin asignar
                                        </span>
                                    )}
                                </p>
                            </div>
                            <button onClick={() => setShowPreQualyModal(false)}
                                className="text-gray-400 hover:text-white text-xl">✕</button>
                        </div>
                        {tituloReparto.startsWith('🔁') && veteranosSinAplicar > 0 && (
                            <div className="mb-3 px-3 py-2 rounded-lg bg-yellow-500/10 border border-yellow-500/30 text-yellow-200 text-xs flex-shrink-0">
                                ⚠️ {veteranosSinAplicar} piloto(s) de la edición anterior siguen pendientes y no entran en el reparto.
                                Aplica las respuestas en la pestaña 🔁 Continuidad (o espera al cierre del plazo).
                            </div>
                        )}
                        <div className="overflow-y-auto flex-1">
                            <table className="w-full text-sm">
                                <thead className="sticky top-0 bg-slate-800 z-10">
                                    <tr className="text-left text-xs text-gray-400 border-b border-white/10">
                                        <th className="pb-2 px-3 py-2 font-medium">#</th>
                                        <th className="pb-2 px-3 py-2 font-medium">GT7 ID</th>
                                        <th className="pb-2 px-3 py-2 font-medium">{tituloReparto.startsWith('🔁') ? 'Motivo' : '⏱ Tiempo'}</th>
                                        <th className="pb-2 px-3 py-2 font-medium">División asignada</th>
                                    </tr>
                                </thead>
                                <tbody className="divide-y divide-white/5">
                                    {preQualyAssignPreview.map((row, idx) => (
                                        <tr key={row.driverName} className={`hover:bg-white/5 ${row.divId ? '' : 'opacity-60'}`}>
                                            <td className="py-2.5 px-3 text-gray-500 font-mono text-xs">{idx + 1}</td>
                                            <td className="py-2.5 px-3 text-white font-medium text-sm">{row.driverName}</td>
                                            <td className="py-2.5 px-3 font-mono text-yellow-300 text-sm">{row.time}</td>
                                            <td className="py-2.5 px-3">
                                                <select
                                                    value={row.divId}
                                                    onChange={e => setPreQualyAssignPreview(prev =>
                                                        prev.map((p, i) => i === idx ? { ...p, divId: e.target.value } : p)
                                                    )}
                                                    className={`px-2 py-1 border rounded text-xs focus:outline-none ${row.divId
                                                        ? 'bg-white/10 border-white/20 text-white'
                                                        : 'bg-orange-500/10 border-orange-400/40 text-orange-300'
                                                        }`}>
                                                    {/* Sin esta opción no había forma de dejar fuera a
                                                        nadie a mano, ni de ver a quien no cabe. */}
                                                    <option value="" className="bg-slate-800">— Sin asignar —</option>
                                                    {sortedDivisions.map(div => {
                                                        const ocupados = preQualyAssignPreview.filter(p => p.divId === div.id).length;
                                                        const cupo = Number(div.maxDrivers) || 15;
                                                        return (
                                                            <option key={div.id} value={div.id} className="bg-slate-800">
                                                                {div.name} ({ocupados}/{cupo})
                                                            </option>
                                                        );
                                                    })}
                                                </select>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        <div className="flex gap-3 mt-4 pt-4 border-t border-white/20 flex-shrink-0">
                            <button onClick={() => setShowPreQualyModal(false)}
                                className="flex-1 px-4 py-2.5 bg-gray-600 hover:bg-gray-700 text-white rounded-lg text-sm">
                                Cancelar
                            </button>
                            <button onClick={handleConfirmPreQualyAssign} disabled={saving}
                                className="flex-1 px-4 py-2.5 bg-gradient-to-r from-purple-600 to-pink-600 hover:from-purple-700 hover:to-pink-700 text-white font-bold rounded-lg text-sm disabled:opacity-50">
                                {saving
                                    ? '⏳ Asignando...'
                                    : `✅ Confirmar (${preQualyAssignPreview.filter(p => p.divId).length} asignados)`}
                            </button>
                        </div>
                    </div>
                </div></ModalPortal>
            )}

            {/* ── Modal: Ascensos/Descensos ── */}
            {showPromotions && promotionPreview && (
                <ModalPortal><div className="fixed inset-0 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
                    <div className="bg-gradient-to-br from-slate-800 to-slate-900 border border-white/30 rounded-xl p-6 w-full max-w-2xl max-h-[80vh] overflow-y-auto">
                        <div className="flex items-center justify-between mb-6">
                            <h3 className="text-xl font-bold text-white">🔄 Preview de Ascensos/Descensos</h3>
                            <button onClick={() => setShowPromotions(false)}
                                className="text-gray-400 hover:text-white text-xl">✕</button>
                        </div>
                        {promotionPreview.length === 0 ? (
                            <p className="text-gray-400 text-center py-8">No hay movimientos que procesar</p>
                        ) : (
                            <div className="space-y-3">
                                {promotionPreview.filter(p => p.type === 'promotion').length > 0 && (<>
                                    <h4 className="text-green-400 font-bold text-sm">⬆️ ASCIENDEN</h4>
                                    {promotionPreview.filter(p => p.type === 'promotion').map((p, i) => (
                                        <div key={i} className="bg-green-500/10 border border-green-500/30 rounded-lg p-3 flex items-center justify-between">
                                            <span className="text-white font-medium">{p.driver}</span>
                                            <span className="text-green-300 text-sm">{p.from} → {p.to}</span>
                                        </div>
                                    ))}
                                </>)}
                                {promotionPreview.filter(p => p.type === 'relegation').length > 0 && (<>
                                    <h4 className="text-red-400 font-bold text-sm mt-4">⬇️ DESCIENDEN</h4>
                                    {promotionPreview.filter(p => p.type === 'relegation').map((p, i) => (
                                        <div key={i} className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 flex items-center justify-between">
                                            <span className="text-white font-medium">{p.driver}</span>
                                            <span className="text-red-300 text-sm">{p.from} → {p.to}</span>
                                        </div>
                                    ))}
                                </>)}
                            </div>
                        )}
                        <div className="flex gap-3 mt-6 pt-4 border-t border-white/20">
                            <button onClick={() => setShowPromotions(false)}
                                className="flex-1 px-4 py-3 bg-gray-600 hover:bg-gray-700 text-white rounded-lg">
                                Cancelar
                            </button>
                            <button onClick={handleApplyPromotions} disabled={saving || promotionPreview.length === 0}
                                className="flex-1 px-4 py-3 bg-gradient-to-r from-green-600 to-emerald-600 hover:from-green-700 hover:to-emerald-700 text-white font-bold rounded-lg disabled:opacity-50">
                                {saving ? '⏳ Aplicando...' : '✅ Aplicar Movimientos'}
                            </button>
                        </div>
                    </div>
                </div></ModalPortal>
            )}
        </div>
    );
}

/**
 * Tarjeta individual de división — tabla GT7 ID + PSN ID
 */
function DivisionCard({
    division,
    divisions,
    regMap,
    editing,
    onEdit,
    onRemove,
    onMove,
    onUpdate,
    onDelete
}) {
    const driverCount = (division.drivers || []).length;

    return (
        <div className="bg-gradient-to-br from-slate-800 to-slate-900 border border-white/20 rounded-xl overflow-hidden">
            {/* Header con color de división */}
            <div className="p-4 flex items-center justify-between" style={{ borderLeft: `4px solid ${division.color}` }}>
                <div className="flex items-center gap-3">
                    <div className="w-4 h-4 rounded-full flex-shrink-0" style={{ backgroundColor: division.color }} />
                    <div>
                        <h3 className="text-white font-bold text-lg">{division.name}</h3>
                        <p className="text-gray-400 text-sm">
                            {driverCount}/{division.maxDrivers} pilotos • Orden #{division.order}
                        </p>
                    </div>
                </div>
                <div className="flex items-center gap-2">
                    {division.hour && (
                        <span className="text-xs bg-blue-500/20 text-blue-300 px-2 py-1 rounded">
                            🕐 {division.hour}h (🇪🇸){localRaceTime(hoyEnEspana(), division.hour) && ` · ${localRaceTime(hoyEnEspana(), division.hour)}h tu hora`}
                        </span>
                    )}
                    {division.hostName && (
                        <span className="text-xs bg-green-500/20 text-green-300 px-2 py-1 rounded">
                            🎮 {division.hostName}
                        </span>
                    )}
                    {division.casterName && (
                        <span className="text-xs bg-purple-500/20 text-purple-300 px-2 py-1 rounded">
                            📺 {division.casterName}
                        </span>
                    )}
                    <button onClick={onEdit}
                        className={`px-3 py-1.5 rounded-lg text-sm transition-colors ${editing ? 'bg-orange-600 text-white' : 'bg-white/10 text-gray-300 hover:bg-white/20'}`}>
                        {editing ? '✕ Cerrar' : '⚙️ Editar'}
                    </button>
                    <button onClick={onDelete}
                        className="px-3 py-1.5 bg-red-600/20 text-red-400 hover:bg-red-600/40 rounded-lg text-sm transition-colors">
                        🗑️
                    </button>
                </div>
            </div>

            {/* Panel de edición */}
            {editing && (
                <div className="p-4 bg-white/5 border-t border-white/10 space-y-4">
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Nombre</label>
                            <input type="text" defaultValue={division.name}
                                onBlur={(e) => e.target.value !== division.name && onUpdate('name', e.target.value)}
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Color</label>
                            <input type="color" defaultValue={division.color}
                                onChange={(e) => onUpdate('color', e.target.value)}
                                className="w-full h-10 rounded-lg cursor-pointer bg-transparent" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">Max Pilotos</label>
                            <input type="number" min="1" max="30" defaultValue={division.maxDrivers}
                                onBlur={(e) => onUpdate('maxDrivers', parseInt(e.target.value) || 15)}
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm" />
                        </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">📺 Caster</label>
                            <input type="text" defaultValue={division.casterName}
                                onBlur={(e) => onUpdate('casterName', e.target.value)}
                                placeholder="Nombre del comentarista"
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🎮 Host</label>
                            <input type="text" defaultValue={division.hostName}
                                onBlur={(e) => onUpdate('hostName', e.target.value)}
                                placeholder="Nombre del anfitrión"
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🔗 Stream URL</label>
                            <input type="text" defaultValue={division.streamUrl}
                                onBlur={(e) => onUpdate('streamUrl', e.target.value)}
                                placeholder="https://..."
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm placeholder-gray-500" />
                        </div>
                        <div>
                            <label className="block text-sm font-medium text-gray-300 mb-1">🕐 Hora (España)</label>
                            <input
                                type="time"
                                defaultValue={division.hour || '22:30'}
                                onBlur={(e) => onUpdate('hour', e.target.value)}
                                className="w-full px-3 py-2 bg-white/10 border border-white/30 rounded-lg text-white text-sm"
                            />
                            <p className="text-gray-500 text-xs mt-1">Hora peninsular española (CET/CEST)</p>
                        </div>
                    </div>
                </div>
            )}

            {/* Tabla de pilotos: GT7 ID + PSN ID */}
            <div className="border-t border-white/10">
                {driverCount === 0 ? (
                    <p className="px-4 py-4 text-gray-500 text-sm italic text-center">Sin pilotos asignados</p>
                ) : (
                    <table className="w-full text-sm">
                        <thead>
                            <tr className="text-left text-xs text-gray-500 border-b border-white/5 bg-white/[0.02]">
                                <th className="px-4 py-2 font-normal w-8">#</th>
                                <th className="px-4 py-2 font-normal">GT7 ID</th>
                                <th className="px-4 py-2 font-normal">PSN ID</th>
                                <th className="px-4 py-2 font-normal w-20"></th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                            {(division.drivers || []).map((driver, idx) => {
                                const info = regMap?.[driver] || {};
                                return (
                                    <tr key={driver} className="group hover:bg-white/5 transition-colors">
                                        <td className="px-4 py-2.5 text-gray-500 font-mono text-xs">{idx + 1}</td>
                                        <td className="px-4 py-2.5 text-white font-medium text-sm">
                                            {info.gt7Id || <span className="text-gray-500 italic text-xs">{driver}</span>}
                                        </td>
                                        <td className="px-4 py-2.5 text-gray-300 text-sm">
                                            {info.psnId || <span className="text-gray-600 text-xs">—</span>}
                                        </td>
                                        <td className="px-4 py-2.5">
                                            <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity justify-end">
                                                {divisions.length > 1 && (
                                                    <select onChange={(e) => {
                                                        if (e.target.value) onMove(driver, e.target.value);
                                                        e.target.value = '';
                                                    }}
                                                        className="bg-transparent border-none text-xs text-blue-400 cursor-pointer"
                                                        title="Mover a otra división">
                                                        <option value="">→</option>
                                                        {divisions.filter(d => d.id !== division.id).sort((a, b) => a.order - b.order).map(d => (
                                                            <option key={d.id} value={d.id} className="bg-slate-800">{d.name}</option>
                                                        ))}
                                                    </select>
                                                )}
                                                <button onClick={() => onRemove(driver)}
                                                    className="text-red-400 hover:text-red-300 text-xs px-1"
                                                    title="Quitar de división">✕</button>
                                            </div>
                                        </td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                )}
            </div>
        </div>
    );
}

/**
 * Estado de la rotación de divisiones durante el campeonato: cuándo toca la
 * siguiente y qué movimientos se aplicaron ya. Los aplica sola la Cloud
 * Function rotar_divisiones; aquí solo se informa.
 */
function RotacionesPanel({ championship, tracks, divisions }) {
    const [abierta, setAbierta] = useState(null);
    const config = configRotacion(championship);
    if (config.mode === 'final') return null;

    const historial = [...(championship?.divisionRotations || [])].sort((a, b) => a.corte - b.corte);
    const proxima = championship?.status === 'completed' ? null : proximaRotacion(championship, tracks);
    const nombreDiv = (id) => divisions.find(d => d.id === id)?.name || '—';
    const fecha = (d) => d.toLocaleString('es-ES', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

    return (
        <div className="bg-white/5 border border-white/10 rounded-xl p-5 space-y-4">
            <div>
                <h3 className="text-white font-bold text-lg">🔄 Ascensos y descensos durante el campeonato</h3>
                <p className="text-gray-400 text-sm mt-1">
                    {config.mode === 'cada'
                        ? `Cada ${config.cadaCarreras} ${config.cadaCarreras === 1 ? 'carrera' : 'carreras'}`
                        : MODOS_ROTACION[config.mode]}
                    {' '}· suben {championship?.divisionsConfig?.promotionCount ?? 5}, bajan {championship?.divisionsConfig?.relegationCount ?? 5}.
                    {' '}Se aplican solos {PLAZO_RECLAMACIONES_HORAS} h después de la carrera que cierra el tramo, si no quedan reclamaciones abiertas.
                </p>
            </div>

            {proxima ? (
                <div className="rounded-lg border border-orange-500/30 bg-orange-500/10 px-4 py-3 text-sm text-orange-100">
                    ⏭️ Próxima rotación tras la carrera {proxima.corte}
                    {proxima.tras?.name && <> ({proxima.tras.name})</>}
                    {proxima.vence && <>: a partir del {fecha(proxima.vence)} (hora española)</>}
                </div>
            ) : (
                <p className="text-sm text-gray-400">No quedan rotaciones pendientes en esta temporada.</p>
            )}

            {historial.length > 0 && (
                <ul className="space-y-2">
                    {historial.map(r => {
                        const suben = (r.moves || []).filter(m => m.type === 'promotion');
                        const bajan = (r.moves || []).filter(m => m.type === 'relegation');
                        return (
                            <li key={r.corte} className="rounded-lg border border-white/10 bg-white/5">
                                <button type="button" onClick={() => setAbierta(abierta === r.corte ? null : r.corte)}
                                    aria-expanded={abierta === r.corte}
                                    className="w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left text-sm">
                                    <span className="text-white">
                                        ✅ Tras la carrera {r.corte}{r.trackName && <> ({r.trackName})</>}
                                        <span className="text-gray-400"> · {fecha(new Date(r.appliedAt))}</span>
                                    </span>
                                    <span className="text-gray-300 whitespace-nowrap">⬆ {suben.length} · ⬇ {bajan.length} {abierta === r.corte ? '▲' : '▼'}</span>
                                </button>
                                {abierta === r.corte && (
                                    <div className="grid sm:grid-cols-2 gap-3 px-4 pb-3 text-xs">
                                        {[['⬆️ Ascensos', suben, 'text-green-300'], ['⬇️ Descensos', bajan, 'text-red-300']].map(([titulo, lista, color]) => (
                                            <div key={titulo}>
                                                <p className={`font-semibold mb-1 ${color}`}>{titulo}</p>
                                                {lista.length === 0 ? <p className="text-gray-500">Ninguno</p> : lista.map(m => (
                                                    <p key={m.driver} className="text-gray-300">{m.driver}: {nombreDiv(m.fromId)} → {nombreDiv(m.toId)}</p>
                                                ))}
                                            </div>
                                        ))}
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            )}
        </div>
    );
}
