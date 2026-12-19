"use client";
import AvisoComunidad from '../components/common/AvisoComunidad';
import { useEffect, useRef, useState } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { FirebaseService } from "../services/firebaseService";
import { useAuth } from "../context/AuthContext";
import Image from "next/image";
import {
    formatDateFull,
    getRaceTime,
    localRaceTime,
    getPreQualyTime,
    getPreQualySessions,
    formatTimeWindow,
    localTimeWindow,
    hoyEnEspana,
    calculateProgress,
    getNextRace,
    getNextEvent,
    estadoCarrera,
    esAbandono,
    ordenarPosiciones,
    getRegistrationState,
    buildGt7IdMap,
    inscripcionCuenta,
    applyPilotIdentities,
    getStandings,
    getDriverStandings,
    getPositionBg,
    getPositionDisplay,
    getResultColors,
    getPositionMedal,
    calculateAdvancedStandings,
    getDriverStats,
    getStandingsByCategory
} from "../utils";
import {
    aplicarIdentidadesACampeonato,
    aplicarIdentidadesAEquipos,
    aplicarIdentidadesAPistas,
    aplicarIdentidadesADivisiones,
    aplicarIdentidadesASanciones,
    ampliarConInscripciones,
} from "../utils/pilotIdentityApply";
import { configRotacion, proximaRotacion, PLAZO_RECLAMACIONES_HORAS } from "../utils/divisionRotation";
import CarUsageTab from "../components/championship/CarUsageTab";
import PreQualyInfo from "../components/championship/PreQualyInfo";
import StandingsTable from "../components/championship/StandingsTable";
import DriverStatsPanel from "../components/championship/DriverStatsPanel";
import LoadingSkeleton from "../components/common/LoadingSkeleton";
import RegistrationForm from "../components/championship/RegistrationForm";
import ClaimForm from '../components/championship/ClaimForm';
import AppealForm, { getAppealWindowStatus, getEligibleAppellants } from '../components/championship/AppealForm';
import DefenseForm from '../components/championship/DefenseForm';
import PodiumImagesTab, { imagenLista } from '../components/championship/PodiumImagesTab';
import { salasDelCampeonato, podioDe } from '../utils/podiumImages';
import { suplentesDeBloque } from '../utils/suplentes';
import { normalizarResultadosPreQualy, textoPreQualyWhatsApp } from '../utils/preQualy';
import { PLAZO_DESCARGO_HORAS, ESTADOS_EN_ESTUDIO, plazoDescargo, descargosDe, acusadosSinDescargo } from '../utils/descargo';
import CarDeclarationModal from '../components/championship/CarDeclarationModal';
import ContinuityModal from '../components/championship/ContinuityModal';
import { CONTINUIDAD, estadoContinuidad } from '../utils/newEdition';
import ExportableStandings from '../components/championship/ExportableStandings';
import RaceBriefing from '../components/championship/RaceBriefing';
import Navbar from '../components/Navbar';
import { transmisionesDe } from '../utils/streamingUtils';
import { normalizarReglas, textoAjuste } from '../utils/roomConfig';
import RoomConfigView from '../components/championship/RoomConfigView';
import ShareButton from '../components/ShareButton';
import { STATUS_LABELS } from '../utils/constants';
import { SEVERITY_CONFIG, isPenaltyCounting } from '../models/Penalty';
import { getInvalidatedEntries, flattenRegistrations, applyDeclarations, categoryLabel, resumenLimitadores } from '../utils/carUsageCalculator';
import { isRegulationsEmpty } from '../utils/regulations';
import RegulationsView from '../components/championship/RegulationsView';
import RegulationsPdfButton from '../components/championship/RegulationsPdfButton';
import ChampionshipInfoPdfButton from '../components/championship/ChampionshipInfoPdfButton';
import PilotTeamAvatar from '../components/common/PilotTeamAvatar';
import TrackLogo from '../components/common/TrackLogo';
import ScrollTabs from '../components/common/ScrollTabs';
import { EfectoSancion } from '../components/championship/SancionDetalle';
import { aplicarSancionesDeCarrera } from '../utils/raceSanctions';
import { useI18n, textoSancion } from '../i18n';

/**
 * Pole, top-3 de clasificación y vuelta rápida de una carrera (o de una
 * división), listos para pintar junto a cada piloto.
 *
 * La tabla de resultados mostraba solo los puntos de carrera, así que un
 * piloto con vuelta rápida aparecía con 25 pts en la carrera y 26 en la
 * clasificación general, sin que se viera de dónde salía el punto.
 *
 * `canon` resuelve alias (PSN ↔ GT7 ID): la qualy suele guardarse con el
 * nombre que eligió el admin, que no siempre es el de la lista de posiciones.
 */
function extrasDeCarrera(resultado, canon) {
    const top3 = resultado?.qualifying?.top3 || {};
    const qualyPts = resultado?.qualifying?.points || {};
    const flDriver = resultado?.fastestLap?.driver || '';
    const flPts = resultado?.fastestLap?.points || {};
    const porPiloto = {};
    const anotar = (nombre, datos) => {
        if (!nombre) return;
        const k = canon(nombre);
        porPiloto[k] = { ...(porPiloto[k] || {}), ...datos };
    };
    [['first', 1], ['second', 2], ['third', 3]].forEach(([clave, pos]) => {
        anotar(top3[clave], { qualyPos: pos, qualyPts: qualyPts[top3[clave]] || 0 });
    });
    anotar(flDriver, { fl: true, flPts: flPts[flDriver] || 0 });
    const hayAlgo = Boolean(top3.first || top3.second || top3.third || flDriver);
    return { porPiloto, top3, qualyPts, flDriver, flPts: flPts[flDriver] || 0, hayAlgo };
}

/** Línea «Clasificación: 1º … · ⚡ Vuelta rápida: …» bajo el título de cada división. */
function ExtrasCarrera({ extras, nombreVisible }) {
    const { t } = useI18n();
    if (!extras.hayAlgo) return null;
    const { top3, qualyPts, flDriver, flPts } = extras;
    const puestos = [['first', 1], ['second', 2], ['third', 3]]
        .filter(([clave]) => top3[clave])
        .map(([clave, pos]) => `${t('campeonato.ordinal', { pos })} ${nombreVisible(top3[clave])}${qualyPts[top3[clave]] ? ` (+${qualyPts[top3[clave]]})` : ''}`);
    return (
        <div className="mb-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-400">
            {puestos.length > 0 && <span>⏱️ {t('campeonato.clasificacionQualy')}: <span className="text-gray-200">{puestos.join(' · ')}</span></span>}
            {flDriver && <span>⚡ {t('campeonato.vueltaRapida')}: <span className="text-gray-200">{nombreVisible(flDriver)}{flPts ? ` (+${flPts})` : ''}</span></span>}
        </div>
    );
}

/** Distintivos de pole/top-3 de qualy y vuelta rápida junto al nombre. */
function ExtrasPiloto({ extra }) {
    const { t } = useI18n();
    if (!extra) return null;
    return (
        <>
            {extra.qualyPos && (
                <span className="ml-1 text-[11px] px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 whitespace-nowrap" title={t('campeonato.puestoQualy', { pos: extra.qualyPos })}>
                    ⏱️ Q{extra.qualyPos}{extra.qualyPts ? ` +${extra.qualyPts}` : ''}
                </span>
            )}
            {extra.fl && (
                <span className="ml-1 text-[11px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 whitespace-nowrap" title={t('campeonato.vueltaRapida')}>
                    ⚡{extra.flPts ? ` +${extra.flPts}` : ''}
                </span>
            )}
        </>
    );
}

export default function ChampionshipDetailPage() {
    const searchParams = useSearchParams();
    const router = useRouter();
    const championshipId = searchParams.get('id');
    const { currentUser, isAdmin } = useAuth();
    const { t, lang, locale } = useI18n();

    const [championship, setChampionship] = useState(null);
    const [teams, setTeams] = useState([]);
    const [tracks, setTracks] = useState([]);
    const [loading, setLoading] = useState(true);
    const [activeTab, setActiveTab] = useState('info'); // standings, calendar, stats, info, penalties
    const [selectedTrack, setSelectedTrack] = useState(null);
    // El mismo modal de carrera sirve para dos cosas: la configuración de sala
    // (antes de correr) y los resultados (cuando existen), cada una con su botón.
    const [vistaCarrera, setVistaCarrera] = useState('sala');
    const abrirCarrera = (track, vista) => { setVistaCarrera(vista); setSelectedTrack(track); };
    const tieneResultados = (track) => {
        const r = track?.results;
        const conDatos = (o) => o && Object.keys(o).length > 0;
        if (championship?.divisionsConfig?.enabled && r?.divisions) {
            return Object.values(r.divisions).some(d => conDatos(d?.racePositions));
        }
        return conDatos(r?.racePositions) || conDatos(track?.points);
    };
    const [showRegistration, setShowRegistration] = useState(false);
    const [showClaimForm, setShowClaimForm] = useState(false);
    const [showCarDeclaration, setShowCarDeclaration] = useState(false);
    // Nueva edición: respuestas de continuidad de los veteranos
    const [continuations, setContinuations] = useState({});
    const [showContinuity, setShowContinuity] = useState(false);
    const [appealFormClaim, setAppealFormClaim] = useState(null);
    const [penalties, setPenalties] = useState([]);
    const [claims, setClaims] = useState([]);
    const [appeals, setAppeals] = useState([]);
    const [defenses, setDefenses] = useState([]);
    const [podiumImages, setPodiumImages] = useState([]);
    const [defenseFormClaim, setDefenseFormClaim] = useState(null);
    const [divisions, setDivisions] = useState([]);
    // Identidades de piloto fusionadas (ver docs/PLAN_FUSION_PILOTOS.md)
    const [pilotIdentities, setPilotIdentities] = useState([]);
    const [selectedDivision, setSelectedDivision] = useState('all');
    // Declaraciones de autos: subcolección aparte, ver firestore.rules
    const [declarations, setDeclarations] = useState({});

    useEffect(() => {
        if (championshipId) {
            loadChampionshipData();
        } else {
            // Sin ?id= se quedaba en «Cargando…» para siempre: el listado de
            // campeonatos está en el inicio.
            router.replace('/');
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [championshipId]);

    // Reclamaciones, alegaciones y descargos solo se ven en la pestaña
    // Sanciones: se leen al abrirla (eran ~1/3 de las lecturas de cada visita).
    const sancionesCargadas = useRef(false);
    const cargarSanciones = async () => {
        if (!championshipId) return;
        const [claimsData, appealsData, defensesData] = await Promise.all([
            FirebaseService.getClaimsByChampionship(championshipId).catch(() => []),
            FirebaseService.getAppealsByChampionship(championshipId).catch(() => []),
            FirebaseService.getDefensesByChampionship(championshipId).catch(() => []),
        ]);
        sancionesCargadas.current = true;
        setClaims(claimsData || []);
        setAppeals(appealsData || []);
        setDefenses(defensesData || []);
    };
    useEffect(() => {
        if (activeTab === 'penalties' && !sancionesCargadas.current) cargarSanciones();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeTab, championshipId]);
    const pestanaInicialFijada = useRef(false);
    useEffect(() => { sancionesCargadas.current = false; pestanaInicialFijada.current = false; }, [championshipId]);

    const loadChampionshipData = async () => {
        if (!championshipId) return;

        setLoading(true);
        // Reset state
        setChampionship(null);
        setTeams([]);
        setTracks([]);

        try {
            // Las declaraciones de autos solo cuentan en la clasificación si el
            // campeonato controla el uso de autos: si no, no se leen.
            const champPromise = FirebaseService.getChampionship(championshipId);
            const [champData, teamsData, tracksData, penaltiesData, divisionsData, declarationsData, identitiesData, podiumImagesData] = await Promise.all([
                champPromise,
                FirebaseService.getTeamsByChampionship(championshipId).catch(() => []),
                FirebaseService.getTracksByChampionship(championshipId).catch(() => []),
                FirebaseService.getPenaltiesByChampionship(championshipId).catch(() => []),
                FirebaseService.getDivisionsByChampionship(championshipId).catch(() => []),
                champPromise
                    .then(c => (c?.carUsageTracking?.enabled ? FirebaseService.getDeclarations(championshipId) : {}))
                    .catch(() => ({})),
                FirebaseService.getPilotIdentities(),
                FirebaseService.getPodiumImages(championshipId),
            ]);
            // Tras enviar una reclamación, descargo o alegación se recarga todo
            if (sancionesCargadas.current) cargarSanciones().catch(() => {});
            setDeclarations(declarationsData || {});
            if (champData?.edition) {
                FirebaseService.getContinuations(championshipId).then(setContinuations).catch(() => {});
            }

            setChampionship(champData);
            setTeams(teamsData || []);
            setTracks(tracksData || []);
            setPenalties(penaltiesData || []);
            setDivisions(divisionsData || []);
            setPodiumImages(podiumImagesData || []);
            // Campeonato finalizado con podios: se abre en ellos, solo al entrar
            if (!pestanaInicialFijada.current) {
                pestanaInicialFijada.current = true;
                if (champData?.status === 'completed' && (podiumImagesData || []).some(imagenLista)) setActiveTab('images');
            }
            setPilotIdentities(identitiesData || []);
        } catch (error) {
            console.error("Error loading championship data:", error);
        } finally {
            setLoading(false);
        }
    };

    if (loading) {
        return <LoadingSkeleton variant="page" message={t('campeonato.cargando')} />;
    }

    if (!championship) {
        return (
            <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-800 flex items-center justify-center">
                <div className="text-center">
                    <div className="text-6xl mb-4">❌</div>
                    <div className="text-white text-xl font-bold mb-4">{t('campeonato.noEncontrado')}</div>
                    <button
                        onClick={() => router.push('/')}
                        className="bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-700 hover:to-red-700 text-white px-6 py-3 rounded-lg font-bold transition-all"
                    >
                        {t('campeonato.volverInicio')}
                    </button>
                </div>
            </div>
        );
    }

    const standings = getStandings(championship, teams, tracks);
    const nextRace = getNextRace(tracks);
    // La Pre-Qualy va antes que la Ronda 1: si sigue pendiente, es ella lo
    // próximo que el piloto necesita saber, no la carrera.
    const nextEvent = getNextEvent(championship, tracks);
    // La hora de cada sala no va ligada a un día: se convierte con la fecha
    // de la próxima carrera (o la de hoy) para acertar con el horario de
    // verano.
    const fechaSalas = nextRace?.date || hoyEnEspana();
    const horaSalaLocal = (hora) => (hora ? localRaceTime(fechaSalas, hora) : null);
    const progress = calculateProgress(tracks, championship);
    // Mismo cálculo que usa la tarjeta del listado: este panel solo miraba
    // `enabled` y el estado, así que un campeonato ya disputado seguía
    // ofreciendo "Inscribirme".
    const registro = getRegistrationState(championship, tracks);

    // Mapa driverName → gt7Id desde registrations (para display en tablas)
    // Nombre → GT7 ID. Helper compartido con la página de pilotos para que
    // todas las listas coteen igual (y cubre también pilotos de equipo, que
    // el mapeo anterior aquí se saltaba).
    const driverGt7Map = buildGt7IdMap(championship, pilotIdentities);
    // Fusiones confirmadas a mano (ver abajo: con estas se consolidan los datos)
    const mapaFusiones = ampliarConInscripciones(applyPilotIdentities({}, pilotIdentities), championship?.registrations);
    // Nombre que se muestra: el de la fusión aunque lo guardado sea el antiguo.
    // Toda lista de esta página pasa por aquí, igual que la clasificación.
    const nombreVisible = (...nombres) => {
        const hay = nombres.filter(Boolean);
        return hay.map(n => mapaFusiones[n]).find(Boolean) || hay.map(n => driverGt7Map[n]).find(Boolean) || hay[0] || '';
    };
    // Nombre canónico para cruzar posiciones con qualy/vuelta rápida.
    const canonPiloto = (n) => nombreVisible(n).trim().toLowerCase();

    // Los datos se consolidan ANTES de calcular la clasificación: un piloto que
    // cambió de nombre a mitad de temporada tenía dos filas con los puntos
    // partidos, y tras fusionarlo las dos pasaban a llamarse igual.
    //
    // Solo se aplica el mapa de fusiones confirmadas a mano, no driverGt7Map:
    // este último incluye además los alias psnId↔gt7Id de las inscripciones, y
    // consolidar por esos cambiaría clasificaciones ya publicadas sin decisión
    // de nadie. La excepción es la inscripción de un piloto ya fusionado a mano:
    // sus otros nombres van al mismo canónico (ver ampliarConInscripciones).
    const championshipFusionado = aplicarIdentidadesACampeonato(championship, mapaFusiones);
    const teamsFusionados = aplicarIdentidadesAEquipos(teams, mapaFusiones);
    const tracksFusionados = aplicarIdentidadesAPistas(tracks, mapaFusiones);
    const divisionsFusionadas = aplicarIdentidadesADivisiones(divisions, mapaFusiones);
    const penaltiesFusionadas = aplicarIdentidadesASanciones(penalties, mapaFusiones);

    // ── Entradas invalidadas por uso de autos ──
    // Las declaraciones viven en su propia subcolección, así que se vuelcan
    // aquí sobre las inscripciones para que todo lo de abajo siga leyendo
    // `declaredCars` sin enterarse de dónde salió.
    const flatRegs = applyDeclarations(
        flattenRegistrations(championship?.registrations || []),
        declarations
    );
    const invalidatedEntries = championship?.carUsageTracking?.enabled
        ? getInvalidatedEntries(tracks, championship.carUsageTracking, flatRegs)
        : new Set();

    // ── Standings Avanzado ──
    const activeDivision = divisionsFusionadas.find(d => d.id === selectedDivision);
    const divisionOptions = selectedDivision !== 'all' && activeDivision
        ? { divisionDrivers: activeDivision.drivers || [], invalidatedEntries }
        : { invalidatedEntries };
    const { driverStandings: advancedDriverStandings, teamStandings: advancedTeamStandings, raceColumns } =
        calculateAdvancedStandings(championshipFusionado, teamsFusionados, tracksFusionados, penaltiesFusionadas, divisionOptions);
    const driverStats = getDriverStats(advancedDriverStandings);

    // Zonas de ascenso/descenso. La división más alta (order menor) no tiene
    // a dónde ascender y la más baja no tiene a dónde descender: con solo
    // Zeus y Poseidon, Zeus mostraba flechas de ascenso y Poseidon de
    // descenso que no llevaban a ninguna parte.
    const divisionesOrdenadas = divisionsFusionadas.slice().sort((a, b) => (a.order || 0) - (b.order || 0));
    const zonasDe = (divId) => {
        const i = divisionesOrdenadas.findIndex(d => d.id === divId);
        const cfg = championship?.divisionsConfig || {};
        if (!cfg.enabled || i < 0) return { promotionZone: 0, relegationZone: 0 };
        return {
            promotionZone: i > 0 ? (cfg.promotionCount || 0) : 0,
            relegationZone: i < divisionesOrdenadas.length - 1 ? (cfg.relegationCount || 0) : 0,
        };
    };
    const { promotionZone, relegationZone } = selectedDivision !== 'all'
        ? zonasDe(selectedDivision)
        : { promotionZone: 0, relegationZone: 0 };

    // ── Standings por División (para vista General con divisiones activas) ──
    const divisionsStandings = championship?.divisionsConfig?.enabled && divisionsFusionadas.length > 0
        ? divisionsFusionadas
            .slice()
            .sort((a, b) => (a.order || 0) - (b.order || 0))
            .map(div => {
                const opts = { divisionDrivers: div.drivers || [], invalidatedEntries };
                const { driverStandings, teamStandings, raceColumns: rc } =
                    calculateAdvancedStandings(championshipFusionado, teamsFusionados, tracksFusionados, penaltiesFusionadas, opts);
                return {
                    division: div,
                    driverStandings,
                    teamStandings,
                    raceColumns: rc,
                    ...zonasDe(div.id),
                };
            })
        : [];

    // ── Imágenes de campeones: salas terminadas con su podio ──
    const salasImagen = salasDelCampeonato(championship, tracks, divisions).map(sala => {
        const tabla = sala.key === 'general'
            ? advancedDriverStandings
            : divisionsStandings.find(d => d.division.id === sala.key)?.driverStandings || [];
        return { ...sala, podium: podioDe(tabla, tracks) };
    });
    // Podios: solo con el campeonato finalizado y alguna imagen lista. Se
    // generan, suben y quitan desde el panel de administración.
    const mostrarImagenes = championship?.status === 'completed' && podiumImages.some(imagenLista);

    // Streaming: detectar si hay una carrera "en vivo" (status 'in-progress')
    const liveTrack = tracks.find(t => t.status === 'in-progress');
    // Todas las transmisiones: una por canal, con sus salas. Antes solo se
    // veía la del campeonato y los casters de las demás salas no aparecían.
    const transmisiones = transmisionesDe(championship, divisions);
    const hasStreaming = transmisiones.length > 0;
    const isLive = liveTrack && hasStreaming;

    return (
        <div className="min-h-screen bg-gradient-to-br from-slate-900 via-blue-900 to-slate-800">
            {/* Barra de navegación y debajo el banner, como las fichas de evento y
                de equipo. Antes esta ficha no tenía barra: desde un campeonato no
                se podía ir a Pilotos o Equipos sin volver a Inicio. */}
            <Navbar />
            {/* Header con Banner */}
            <div className="relative">
                {championship.banner ? (
                    <div className="relative w-full h-80 bg-black">
                        <Image
                            src={championship.banner}
                            alt={championship.name}
                            fill
                            className="object-cover opacity-60"
                            priority
                        />
                        <div className="absolute inset-0 bg-gradient-to-t from-slate-900 via-slate-900/50 to-transparent"></div>
                    </div>
                ) : (
                    <div className="w-full h-80 bg-gradient-to-r from-orange-600 to-red-600"></div>
                )}

                {/* Contenido del header */}
                <div className="absolute bottom-0 left-0 right-0 px-4 sm:px-6 py-6">
                    <div className="max-w-7xl mx-auto">
                        {/* Breadcrumb */}
                        <div className="flex items-center gap-2 text-sm text-gray-300 mb-4">
                            <button
                                onClick={() => router.push('/')}
                                className="hover:text-white transition-colors"
                            >
                                {t('nav.inicio')}
                            </button>
                            <span>/</span>
                            <span className="text-white">{t('campeonato.campeonatos')}</span>
                            <span>/</span>
                            <span className="text-orange-400">{championship.name}</span>
                        </div>

                        {/* Título y info — en móvil se apila: con los botones en la
                            misma fila la cabecera desbordaba el viewport y, al
                            ensanchar el documento, descuadraba TODOS los modales
                            de esta página (inscripción, reclamación, declaración
                            de autos), además de dejar "Ver Stream" fuera de
                            pantalla e inalcanzable (body tiene overflow-x hidden). */}
                        <div className="flex flex-col items-start gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
                            <div>
                                <h1 className="text-4xl sm:text-5xl font-bold text-white mb-2">
                                    {championship.name}
                                </h1>
                                <div className="flex items-center gap-4 flex-wrap">
                                    {championship.season && (
                                        <span className="text-orange-400 font-semibold">
                                            📅 {t('campeonato.temporada', { temporada: championship.season })}
                                        </span>
                                    )}
                                    <span className="text-gray-300">
                                        {championship.settings?.isTeamChampionship ? t('campeonato.porEquipos') : t('campeonato.individual')}
                                    </span>
                                    <span className="text-gray-300">
                                        🏁 {t('campeonato.progresoCarreras', { hechas: progress.completed, total: progress.total })}
                                    </span>
                                    {isLive && (
                                        <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-red-600 text-white text-sm font-bold rounded-full animate-pulse">
                                            <span className="w-2 h-2 bg-white rounded-full"></span>
                                            {t('campeonato.enVivo')}
                                        </span>
                                    )}
                                </div>
                            </div>

                            <div className="flex items-center gap-3 flex-wrap">
                                {/* Botón Compartir */}
                                <ShareButton
                                    type="championship"
                                    id={championshipId}
                                    title={championship.name}
                                    version={championship.updatedAt}
                                />

                                {/* Toda la información del campeonato en un PDF */}
                                <ChampionshipInfoPdfButton championship={championship} tracks={tracks} divisions={divisions} />

                                {isAdmin() && (
                                    <button
                                        onClick={() => router.push(`/championshipsAdmin?id=${championshipId}`)}
                                        className="bg-purple-600 hover:bg-purple-700 text-white px-4 py-2 rounded-lg font-semibold text-sm transition-colors"
                                    >
                                        ⚙️ Admin
                                    </button>
                                )}

                                {/* Un botón por transmisión, con el caster: con varias salas
                                    hay varios canales y todos merecen el mismo sitio. */}
                                {transmisiones.map(tm => (
                                    <a
                                        key={tm.url}
                                        href={tm.url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        title={tm.salas.length ? t('campeonato.narra', { salas: tm.salas.map(x => x.name).join(', ') }) : undefined}
                                        className={`inline-flex items-center gap-2 px-4 py-2 rounded-lg font-semibold text-sm transition-all ${isLive
                                            ? 'bg-red-600 hover:bg-red-700 text-white animate-pulse'
                                            : 'bg-white/10 hover:bg-white/20 border border-white/30 text-white'
                                            }`}
                                    >
                                        {tm.plataforma?.icon || '📺'}
                                        {transmisiones.length > 1
                                            ? <span>{isLive ? `${t('campeonato.enVivoCorto')} · ` : ''}{tm.caster}</span>
                                            : <span>{isLive ? t('campeonato.verEnVivo') : t('campeonato.verStream')}</span>}
                                    </a>
                                ))}
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Tabs Navigation */}
            <div className="border-b border-white/10 bg-slate-900/95 backdrop-blur-sm sticky z-40" style={{ top: 'var(--navbar-h, 0px)' }}>
                <div className="max-w-7xl mx-auto px-4 sm:px-6">
                    <ScrollTabs activeKey={activeTab}>
                        {[
                            ...(mostrarImagenes ? [{ id: 'images', label: t('campeonato.pestanas.imagenes'), icon: '🏆' }] : []),
                            { id: 'info', label: t('campeonato.pestanas.info'), icon: 'ℹ️' },
                            { id: 'standings', label: t('campeonato.pestanas.clasificacion'), icon: '📊' },
                            { id: 'calendar', label: t('campeonato.pestanas.calendario'), icon: '📅' },
                            { id: 'stats', label: t('campeonato.pestanas.estadisticas'), icon: '📈' },
                            ...(championship?.preQualy?.enabled ? [{ id: 'prequaly', label: t('campeonato.pestanas.prequaly'), icon: '🎯' }] : []),
                            ...(championship?.divisionsConfig?.enabled ? [{ id: 'salas', label: t('campeonato.pestanas.salas'), icon: '🏟️' }] : []),
                            ...(championship?.carUsageTracking?.enabled ? [{ id: 'cars', label: t('campeonato.pestanas.autos'), icon: '🚗' }] : []),
                            ...(championship.penaltiesConfig?.enabled ? [{ id: 'penalties', label: t('campeonato.pestanas.sanciones'), icon: '⚠️' }] : [])
                        ].map(tab => (
                            <button
                                key={tab.id}
                                role="tab"
                                aria-selected={activeTab === tab.id}
                                onClick={() => setActiveTab(tab.id)}
                                className={`
                                    px-4 sm:px-6 py-4 font-semibold text-sm whitespace-nowrap transition-all
                                    ${activeTab === tab.id
                                        ? 'text-white border-b-2 border-orange-500 bg-white/5'
                                        : 'text-gray-400 hover:text-white hover:bg-white/5'
                                    }
                                `}
                            >
                                {tab.label}
                            </button>
                        ))}
                    </ScrollTabs>
                </div>
            </div>

            {/* Content Area */}
            <div className="max-w-7xl mx-auto px-4 sm:px-6 py-8">
                <div className="grid lg:grid-cols-4 gap-8">
                    {/* Main Content - 3 columns */}
                    {/* min-w-0: sin esto, un elemento con texto/URL largo sin
                        wrap dentro de esta columna puede forzarla más ancha
                        que el espacio disponible (los hijos de CSS grid no
                        se achican por debajo de su ancho intrínseco por
                        defecto) — empuja al sidebar fuera del viewport en
                        vez de que el contenido haga wrap o scroll interno. */}
                    <div className="lg:col-span-3 min-w-0">
                        {activeTab === 'images' && (
                            <PodiumImagesTab
                                salas={salasImagen}
                                images={podiumImages}
                            />
                        )}
                        {/* TAB: Clasificación */}
                        {activeTab === 'standings' && (
                            <div className="space-y-6">
                                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
                                    <h2 className="text-3xl font-bold text-white flex items-center gap-3">
                                        📊 {t('campeonato.clasificacionActual')}
                                    </h2>
                                    <div className="flex flex-wrap gap-2">
                                        <ExportableStandings
                                            standings={advancedDriverStandings}
                                            teamStandings={advancedTeamStandings}
                                            championship={championship}
                                            progress={progress}
                                            raceColumns={raceColumns}
                                        />
                                        <RaceBriefing
                                            nextRace={nextRace}
                                            championship={championship}
                                            transmisiones={transmisiones}
                                            progress={progress}
                                        />
                                    </div>
                                </div>

                                {/* Selector de División */}
                                {championship?.divisionsConfig?.enabled && divisions.length > 0 && (
                                    <div className="flex flex-wrap gap-2 mb-6">
                                        <button
                                            onClick={() => setSelectedDivision('all')}
                                            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${selectedDivision === 'all'
                                                ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/30'
                                                : 'bg-white/10 text-gray-300 hover:bg-white/20'
                                                }`}
                                        >
                                            🏁 {t('campeonato.todasSalas')}
                                        </button>
                                        {divisions.map(div => (
                                            <button
                                                key={div.id}
                                                onClick={() => setSelectedDivision(div.id)}
                                                className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${selectedDivision === div.id
                                                    ? 'text-white shadow-lg'
                                                    : 'bg-white/10 text-gray-300 hover:bg-white/20'
                                                    }`}
                                                style={selectedDivision === div.id ? {
                                                    backgroundColor: div.color || '#f97316',
                                                    boxShadow: `0 10px 15px -3px ${div.color || '#f97316'}40`
                                                } : {}}
                                            >
                                                <span className="w-3 h-3 rounded-full" style={{ backgroundColor: div.color || '#f97316' }} />
                                                {div.name}
                                                <span className="text-xs opacity-75">({(div.drivers || []).length})</span>
                                            </button>
                                        ))}
                                    </div>
                                )}

                                {/* ── Vista: TODAS LAS SALAS (divisiones activadas + selectedDivision === 'all') ── */}
                                {championship?.divisionsConfig?.enabled && divisions.length > 0 && selectedDivision === 'all' && (
                                    <div className="space-y-8">
                                        {divisionsStandings.map(({ division: div, driverStandings: ds, teamStandings: ts, raceColumns: rc, promotionZone: pz, relegationZone: rz }) => (
                                            <div key={div.id}>
                                                {/* Header de sala */}
                                                <div
                                                    className="flex items-center gap-3 mb-3 px-4 py-3 rounded-xl"
                                                    style={{ background: `linear-gradient(135deg, ${div.color || '#f97316'}20, ${div.color || '#f97316'}08)`, border: `1px solid ${div.color || '#f97316'}30` }}
                                                >
                                                    <div
                                                        className="w-9 h-9 rounded-lg flex items-center justify-center text-white font-bold text-base flex-shrink-0"
                                                        style={{ backgroundColor: div.color || '#f97316' }}
                                                    >
                                                        {div.order}
                                                    </div>
                                                    <div className="flex-1">
                                                        <div className="text-white font-bold text-lg leading-tight">{div.name}</div>
                                                        <div className="text-xs flex flex-wrap gap-x-3 gap-y-0.5 mt-0.5" style={{ color: `${div.color || '#f97316'}cc` }}>
                                                            <span>{t('campeonato.pilotos', { n: (div.drivers || []).length })}</span>
                                                            {div.hour && <span>🕐 {div.hour}h <span className="opacity-70">({t('campeonato.espana')}){horaSalaLocal(div.hour) && ` · ${t('campeonato.tuHora', { hora: horaSalaLocal(div.hour) })}`}</span></span>}
                                                            {div.hostName && <span>🎮 {t('campeonato.host', { host: div.hostName })}</span>}
                                                            {div.casterName && <span>📺 {div.casterName}</span>}
                                                        </div>
                                                    </div>
                                                    <button
                                                        onClick={() => setSelectedDivision(div.id)}
                                                        className="text-xs px-3 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-gray-300 hover:text-white transition-colors"
                                                    >
                                                        {t('campeonato.verDetalle')}
                                                    </button>
                                                </div>

                                                {/* Tabla de clasificación de la sala */}
                                                {ds.length === 0 ? (
                                                    <div className="bg-white/5 border border-white/10 rounded-xl p-6 text-center">
                                                        <p className="text-gray-400 text-sm">{t('campeonato.sinDatosSala')}</p>
                                                    </div>
                                                ) : championship.settings?.isTeamChampionship ? (
                                                    <div className="space-y-4">
                                                        <StandingsTable
                                                            standings={ts}
                                                            type="teams"
                                                            title={`${div.name} — ${t('campeonato.equipos')}`}
                                                            accentColor="orange"
                                                            showRaceColumns={rc.length > 0}
                                                            showStatsColumns={rc.length > 0}
                                                            raceColumns={rc}
                                                            driverGt7Map={driverGt7Map}
                                                        />
                                                        <StandingsTable
                                                            standings={ds}
                                                            type="drivers"
                                                            title={`${div.name} — ${t('campeonato.pilotosTitulo')}`}
                                                            accentColor="blue"
                                                            showTeamColumn={true}
                                                            showCategoryColumn={true}
                                                            showRaceColumns={rc.length > 0}
                                                            showStatsColumns={rc.length > 0}
                                                            raceColumns={rc}
                                                            promotionZone={pz}
                                                            relegationZone={rz}
                                                            driverGt7Map={driverGt7Map}
                                                        />
                                                    </div>
                                                ) : (
                                                    <StandingsTable
                                                        standings={ds}
                                                        type="individual"
                                                        title={div.name}
                                                        accentColor="orange"
                                                        showTeamColumn={true}
                                                        showCategoryColumn={true}
                                                        showRaceColumns={rc.length > 0}
                                                        showStatsColumns={rc.length > 0}
                                                        raceColumns={rc}
                                                        promotionZone={pz}
                                                        relegationZone={rz}
                                                        driverGt7Map={driverGt7Map}
                                                    />
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                )}

                                {/* ── Vista: DIVISIÓN ESPECÍFICA o SIN DIVISIONES ── */}
                                {(!championship?.divisionsConfig?.enabled || !divisions.length || selectedDivision !== 'all') && (
                                    <>
                                        {/* Clasificación de Equipos */}
                                        {championship.settings?.isTeamChampionship && (
                                            <div className="space-y-6">
                                                <StandingsTable
                                                    standings={advancedTeamStandings}
                                                    type="teams"
                                                    title={t('campeonato.clasifEquipos')}
                                                    accentColor="orange"
                                                    showRaceColumns={raceColumns.length > 0}
                                                    showStatsColumns={raceColumns.length > 0}
                                                    raceColumns={raceColumns}
                                                    driverGt7Map={driverGt7Map}
                                                />
                                                <StandingsTable
                                                    standings={advancedDriverStandings}
                                                    type="drivers"
                                                    title={t('campeonato.clasifIndividual')}
                                                    accentColor="blue"
                                                    showTeamColumn={true}
                                                    showCategoryColumn={true}
                                                    showRaceColumns={raceColumns.length > 0}
                                                    showStatsColumns={raceColumns.length > 0}
                                                    raceColumns={raceColumns}
                                                    promotionZone={promotionZone}
                                                    relegationZone={relegationZone}
                                                    driverGt7Map={driverGt7Map}
                                                />
                                            </div>
                                        )}

                                        {/* Clasificación Individual */}
                                        {!championship.settings?.isTeamChampionship && (
                                            <StandingsTable
                                                standings={advancedDriverStandings}
                                                type="individual"
                                                accentColor="orange"
                                                showTeamColumn={true}
                                                showCategoryColumn={true}
                                                showRaceColumns={raceColumns.length > 0}
                                                showStatsColumns={raceColumns.length > 0}
                                                raceColumns={raceColumns}
                                                promotionZone={promotionZone}
                                                relegationZone={relegationZone}
                                                driverGt7Map={driverGt7Map}
                                            />
                                        )}

                                        {/* Sub-tablas por categoría — campeonatos multicategoría */}
                                        {championship.settings?.isMultiCategory && (() => {
                                            const requiredCats = championship.settings?.requiredCategoriesPerTeam || [];
                                            const byCat = getStandingsByCategory(advancedDriverStandings);
                                            const catsToShow = requiredCats.length > 0
                                                ? requiredCats
                                                : Object.keys(byCat).filter(c => c !== 'Sin categoría');
                                            if (catsToShow.length === 0) return null;
                                            return (
                                                <div className="space-y-4">
                                                    <h3 className="text-xl font-bold text-white flex items-center gap-2">
                                                        🏁 {t('campeonato.clasifCategoria')}
                                                    </h3>
                                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                                        {catsToShow.map(cat => {
                                                            const catDrivers = byCat[cat] || [];
                                                            if (catDrivers.length === 0) return null;
                                                            return (
                                                                <div key={cat} className="bg-white/5 border border-white/10 rounded-xl p-4">
                                                                    <h4 className="text-white font-bold mb-3 flex items-center gap-2">
                                                                        <span className="px-2 py-0.5 bg-orange-600/30 text-orange-300 rounded text-sm">{cat}</span>
                                                                        {t('campeonato.campeonesCat', { cat })}
                                                                    </h4>
                                                                    <div className="space-y-2">
                                                                        {catDrivers.slice(0, 5).map((d, idx) => (
                                                                            <div key={d.name} className="flex items-center justify-between py-1.5 border-b border-white/5 last:border-0">
                                                                                <div className="flex items-center gap-2">
                                                                                    <span className="text-gray-400 text-sm w-5 text-right">{idx + 1}</span>
                                                                                    <span className="text-white text-sm">{d.name}</span>
                                                                                    {d.team && (
                                                                                        <span className="text-xs text-gray-500">({d.team})</span>
                                                                                    )}
                                                                                </div>
                                                                                <span className="text-orange-400 font-bold text-sm">{d.totalPoints} pts</span>
                                                                            </div>
                                                                        ))}
                                                                    </div>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            );
                                        })()}
                                    </>
                                )}
                            </div>
                        )}

                        {/* TAB: Calendario */}
                        {activeTab === 'calendar' && (
                            <div>
                                <h2 className="text-3xl font-bold text-white mb-6 flex items-center gap-3">
                                    📅 {t('campeonato.calendario')}
                                </h2>

                                {/* Selector de División para filtrar resultados */}
                                {championship?.divisionsConfig?.enabled && divisions.length > 0 && (
                                    <div className="flex flex-wrap gap-2 mb-6">
                                        <button
                                            onClick={() => setSelectedDivision('all')}
                                            className={`px-4 py-2 rounded-lg text-sm font-medium transition-all ${selectedDivision === 'all'
                                                ? 'bg-orange-500 text-white shadow-lg shadow-orange-500/30'
                                                : 'bg-white/10 text-gray-300 hover:bg-white/20'
                                                }`}
                                        >
                                            🏁 {t('campeonato.todasSalas')}
                                        </button>
                                        {divisions.map(div => (
                                            <button
                                                key={div.id}
                                                onClick={() => setSelectedDivision(div.id)}
                                                className={`px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-2 ${selectedDivision === div.id
                                                    ? 'text-white shadow-lg'
                                                    : 'bg-white/10 text-gray-300 hover:bg-white/20'
                                                    }`}
                                                style={selectedDivision === div.id ? {
                                                    backgroundColor: div.color || '#f97316',
                                                    boxShadow: `0 10px 15px -3px ${div.color || '#f97316'}40`
                                                } : {}}
                                            >
                                                <span className="w-3 h-3 rounded-full" style={{ backgroundColor: div.color || '#f97316' }} />
                                                {div.name}
                                                <span className="text-xs opacity-75">({(div.drivers || []).length})</span>
                                            </button>
                                        ))}
                                    </div>
                                )}

                                <div className="space-y-4">
                                    {/* Pre-Qualy */}
                                    <PreQualyInfo
                                        championship={championship}
                                        subtitulo={t('campeonato.prequalySubtitulo')}
                                        conEtiquetaPrevia
                                    />

                                    {tracks.length === 0 ? (
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-12 text-center">
                                            <div className="text-6xl mb-4">🏁</div>
                                            <p className="text-gray-300 text-lg">{t('campeonato.sinCarreras')}</p>
                                        </div>
                                    ) : (
                                        tracks.sort((a, b) => new Date(a.date) - new Date(b.date)).map((track, index) => (
                                            <div
                                                key={track.id || index}
                                                className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10 hover:border-orange-500/50 transition-all"
                                            >
                                                <div className="flex items-start justify-between gap-3 mb-4">
                                                    <div className="flex-1 min-w-0">
                                                        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-2">
                                                            <span className="text-2xl font-bold text-orange-400">R{track.round}</span>
                                                            <TrackLogo name={track.name} size="sm" />
                                                            <h3 className="text-xl font-bold text-white break-words min-w-0">{track.name}</h3>
                                                        </div>
                                                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-gray-300">
                                                            <span>📅 {formatDateFull(track.date, locale)}</span>
                                                            <span>🕐 {getRaceTime(championship, track)}h <span className="opacity-70">({t('campeonato.espana')}){localRaceTime(track.date, getRaceTime(championship, track)) && ` · ${t('campeonato.tuHora', { hora: localRaceTime(track.date, getRaceTime(championship, track)) })}`}</span></span>
                                                            {track.country && <span>📍 {track.country}</span>}
                                                            {track.category && (
                                                                <span className="bg-blue-600/30 px-2 py-1 rounded text-sm">
                                                                    {track.category}
                                                                </span>
                                                            )}
                                                        </div>
                                                    </div>
                                                    <div className="flex-shrink-0 whitespace-nowrap">
                                                        {/* El estado sale de los datos, no de track.status:
                                                            nadie actualiza ese campo al correr la carrera. */}
                                                        {estadoCarrera(track) === 'completada' && (
                                                            <span className="bg-green-500 text-white text-xs px-3 py-1 rounded-full font-bold">{t('campeonato.estado.completada')}</span>
                                                        )}
                                                        {estadoCarrera(track) === 'en-curso' && (
                                                            <span className="bg-yellow-500 text-white text-xs px-3 py-1 rounded-full font-bold">{t('campeonato.estado.enCurso')}</span>
                                                        )}
                                                        {estadoCarrera(track) === 'pendiente' && (
                                                            <span className="bg-red-500 text-white text-xs px-3 py-1 rounded-full font-bold">{t('campeonato.estado.pendiente')}</span>
                                                        )}
                                                    </div>
                                                </div>

                                                {/* Autos específicos (si aplica) */}
                                                {track.specificCars && (
                                                    <div className="mt-3 inline-flex items-start gap-2 bg-orange-500/15 border border-orange-500/30 text-orange-100 px-3 py-2 rounded-lg text-sm">
                                                        <span className="font-semibold">🚗 {t('campeonato.autosObligatorios')}:</span>
                                                        <span className="text-orange-50">
                                                            {(track.allowedCars && track.allowedCars.length > 0)
                                                                ? track.allowedCars.join(', ')
                                                                : t('campeonato.listaPendiente')}
                                                        </span>
                                                    </div>
                                                )}

                                                {/* Resumen de la sala: lo que más cambia de una fecha a otra, con
                                                    los nombres del juego. La configuración completa, en «Ver
                                                    configuración de sala». */}
                                                {(() => {
                                                    const reglas = normalizarReglas(track.rules || {});
                                                    const ajuste = (id) => textoAjuste(track, id, reglas, lang);
                                                    const chips = [
                                                        ajuste('__victoria'),
                                                        reglas.weather && ajuste('weather'),
                                                        reglas.mechanicalDamage && t('campeonato.chips.danoMecanico', { v: ajuste('mechanicalDamage') }),
                                                        reglas.tireWear && t('campeonato.chips.desgaste', { v: ajuste('tireWear') }),
                                                        reglas.fuelConsumption && t('campeonato.chips.consumo', { v: ajuste('fuelConsumption') }),
                                                        reglas.requiredCompounds?.length > 0 && t('campeonato.chips.requeridos', { v: ajuste('requiredCompounds') }),
                                                        reglas.qualyDuration && t('campeonato.chips.clasificacion', { v: ajuste('qualyDuration') }),
                                                    ].filter(Boolean);
                                                    if (chips.length === 0) return null;
                                                    return (
                                                        <div className="mt-3 flex flex-wrap gap-2 text-xs">
                                                            {chips.map(c => (
                                                                <span key={c} className="bg-white/5 border border-white/10 text-gray-200 px-2 py-1 rounded">{c}</span>
                                                            ))}
                                                        </div>
                                                    );
                                                })()}

                                                {/* Notas del circuito */}
                                                {track.rules?.notes && (
                                                    <div className="mt-3 bg-blue-500/10 border border-blue-500/20 rounded-lg p-3">
                                                        <p className="text-blue-200 text-sm whitespace-pre-line">{track.rules.notes}</p>
                                                    </div>
                                                )}
                                                {track.layoutImage && (
                                                    <div className="relative w-full h-40 bg-black/30 rounded-lg overflow-hidden mt-4">
                                                        <Image
                                                            src={track.layoutImage}
                                                            alt={track.name}
                                                            fill
                                                            className="object-contain p-2"
                                                        />
                                                    </div>
                                                )}

                                                {/* Configuración de sala y, cuando los hay, resultados */}
                                                <div className="mt-4 pt-4 border-t border-white/10 flex flex-wrap justify-end gap-2">
                                                    {tieneResultados(track) && (
                                                        <button
                                                            onClick={() => abrirCarrera(track, 'resultados')}
                                                            className="inline-flex items-center gap-2 px-4 py-2 bg-green-600/30 hover:bg-green-600/50 border border-green-400/40 text-green-200 rounded-lg text-sm font-semibold transition-all"
                                                        >
                                                            📊 {t('campeonato.verResultados')}
                                                        </button>
                                                    )}
                                                    <button
                                                        onClick={() => abrirCarrera(track, 'sala')}
                                                        className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600/30 hover:bg-blue-600/50 border border-blue-400/40 text-blue-200 rounded-lg text-sm font-semibold transition-all"
                                                    >
                                                        🎮 {t('campeonato.verSala')}
                                                    </button>
                                                </div>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>
                        )}

                        {/* TAB: Estadísticas */}
                        {activeTab === 'stats' && (
                            <div>
                                <h2 className="text-3xl font-bold text-white mb-6 flex items-center gap-3">
                                    📈 {t('campeonato.estadisticas')}
                                </h2>
                                <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
                                    <div className="bg-gradient-to-br from-orange-600 to-red-600 rounded-xl p-6 text-white">
                                        <div className="text-4xl mb-2">🏁</div>
                                        <div className="text-3xl font-bold">{tracks.length}</div>
                                        <div className="text-sm opacity-90">{t('campeonato.stats.carreras')}</div>
                                    </div>
                                    <div className="bg-gradient-to-br from-blue-600 to-indigo-600 rounded-xl p-6 text-white">
                                        <div className="text-4xl mb-2">✓</div>
                                        <div className="text-3xl font-bold">{progress.completed}</div>
                                        <div className="text-sm opacity-90">{t('campeonato.stats.completadas')}</div>
                                    </div>
                                    <div className="bg-gradient-to-br from-green-600 to-emerald-600 rounded-xl p-6 text-white">
                                        <div className="text-4xl mb-2">👥</div>
                                        <div className="text-3xl font-bold">
                                            {championship.settings?.isTeamChampionship
                                                ? teams.reduce((sum, t) => sum + (t.drivers?.length || 0), 0)
                                                : (championship.drivers?.length || 0)
                                            }
                                        </div>
                                        <div className="text-sm opacity-90">{t('campeonato.stats.pilotos')}</div>
                                    </div>
                                    {championship.settings?.isTeamChampionship && (
                                        <div className="bg-gradient-to-br from-purple-600 to-pink-600 rounded-xl p-6 text-white">
                                            <div className="text-4xl mb-2">🏆</div>
                                            <div className="text-3xl font-bold">{teams.length}</div>
                                            <div className="text-sm opacity-90">{t('campeonato.stats.equipos')}</div>
                                        </div>
                                    )}
                                </div>

                                {/* Panel de estadísticas detalladas */}
                                <DriverStatsPanel
                                    driverStandings={advancedDriverStandings}
                                    stats={driverStats}
                                    driverGt7Map={driverGt7Map}
                                />
                            </div>
                        )}

                        {/* TAB: Salas / Divisiones */}
                        {activeTab === 'salas' && championship?.divisionsConfig?.enabled && (() => {
                            const maxPerSala = championship.divisionsConfig.maxDriversPerDivision || 15;
                            const approvedRegistrations = (championship.registrations || [])
                                .filter(r => inscripcionCuenta(r, championship));
                            const totalAssigned = divisions.reduce((sum, d) => sum + (d.drivers || []).length, 0);
                            const allAssignedDrivers = new Set(divisions.flatMap(d => d.drivers || []).map(canonPiloto));
                            // Un piloto está asignado si CUALQUIERA de sus identificadores aparece en alguna división
                            // (DivisionsTab guarda la clave con prioridad r.name || r.psnId || r.gt7Id)
                            const unassigned = approvedRegistrations.filter(r =>
                                ![r.name, r.psnId, r.gt7Id].some(n => n && allAssignedDrivers.has(canonPiloto(n)))
                            );

                            return (
                                <div className="space-y-6">
                                    <div className="flex items-center justify-between">
                                        <h2 className="text-3xl font-bold text-white flex items-center gap-3">
                                            🏟️ {t('campeonato.salas.titulo')}
                                        </h2>
                                        <div className="flex items-center gap-3 text-sm text-gray-400">
                                            <span>👥 {t('campeonato.salas.asignados', { a: totalAssigned, total: approvedRegistrations.length })}</span>
                                        </div>
                                    </div>

                                    {/* Resumen */}
                                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-4 text-center">
                                            <div className="text-2xl font-bold text-orange-400">{divisions.length}</div>
                                            <div className="text-gray-400 text-xs mt-1">{t('campeonato.salas.activas')}</div>
                                        </div>
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-4 text-center">
                                            <div className="text-2xl font-bold text-blue-400">{maxPerSala}</div>
                                            <div className="text-gray-400 text-xs mt-1">{t('campeonato.salas.maxPorSala')}</div>
                                        </div>
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-4 text-center">
                                            <div className="text-2xl font-bold text-green-400">{totalAssigned}</div>
                                            <div className="text-gray-400 text-xs mt-1">{t('campeonato.salas.pilotosAsignados')}</div>
                                        </div>
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-4 text-center">
                                            <div className="text-2xl font-bold text-yellow-400">{unassigned.length}</div>
                                            <div className="text-gray-400 text-xs mt-1">{t('campeonato.salas.sinAsignar')}</div>
                                        </div>
                                    </div>

                                    {/* Cards de cada sala */}
                                    {divisions.length === 0 ? (
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-10 text-center">
                                            <div className="text-5xl mb-3">🏟️</div>
                                            <p className="text-gray-300 font-semibold mb-1">{t('campeonato.salas.sinConfigurar')}</p>
                                            <p className="text-gray-500 text-sm">{t('campeonato.salas.trasPrequaly')}</p>
                                        </div>
                                    ) : (
                                        <div className="grid sm:grid-cols-2 gap-6">
                                            {divisions.sort((a, b) => (a.order || 0) - (b.order || 0)).map(div => {
                                                const pilots = div.drivers || [];
                                                const spotsUsed = pilots.length;
                                                const spotsLeft = maxPerSala - spotsUsed;
                                                const fillPct = Math.min((spotsUsed / maxPerSala) * 100, 100);
                                                const divColor = div.color || '#f97316';
                                                const displayHour = div.hour || '22:30';

                                                return (
                                                    <div
                                                        key={div.id}
                                                        className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl border overflow-hidden"
                                                        style={{ borderColor: `${divColor}40` }}
                                                    >
                                                        {/* Header de la sala */}
                                                        <div
                                                            className="px-5 py-4 flex items-center justify-between"
                                                            style={{ background: `linear-gradient(135deg, ${divColor}20, ${divColor}08)` }}
                                                        >
                                                            <div className="flex items-center gap-3">
                                                                <div
                                                                    className="w-10 h-10 rounded-xl flex items-center justify-center text-white font-bold text-lg shadow"
                                                                    style={{ backgroundColor: divColor }}
                                                                >
                                                                    {div.order || '—'}
                                                                </div>
                                                                <div>
                                                                    <div className="text-white font-bold text-lg leading-tight">{div.name}</div>
                                                                    <div className="text-xs mt-0.5 flex flex-wrap gap-x-3 gap-y-1" style={{ color: `${divColor}cc` }}>
                                                                        <span>{t('campeonato.salas.sala', { n: div.order })}</span>
                                                                        <span>🕐 {displayHour}h ({t('campeonato.espana')}){horaSalaLocal(displayHour) && ` · ${t('campeonato.tuHora', { hora: horaSalaLocal(displayHour) })}`}</span>
                                                                    </div>
                                                                </div>
                                                            </div>
                                                            <div className="text-right">
                                                                <div className="text-white font-bold text-xl">{spotsUsed}<span className="text-gray-400 text-sm font-normal">/{maxPerSala}</span></div>
                                                                <div className="text-xs text-gray-400">{spotsLeft > 0 ? t('campeonato.salas.libres', { n: spotsLeft }) : t('campeonato.salas.completa')}</div>
                                                            </div>
                                                        </div>

                                                        {/* Barra de progreso de ocupación */}
                                                        <div className="px-5 py-2 bg-black/20">
                                                            <div className="w-full bg-white/10 rounded-full h-1.5">
                                                                <div
                                                                    className="h-full rounded-full transition-all"
                                                                    style={{ width: `${fillPct}%`, backgroundColor: divColor }}
                                                                />
                                                            </div>
                                                        </div>

                                                        {/* Caster / Host / Stream */}
                                                        <div className="px-5 py-3 border-b flex flex-wrap gap-3 text-sm" style={{ borderColor: `${divColor}20` }}>
                                                            <div className="flex items-center gap-1.5 text-gray-300">
                                                                <span className="text-base">🕐</span>
                                                                <span>{displayHour}h <span className="text-gray-500">({t('campeonato.espana')}){horaSalaLocal(displayHour) && ` · ${t('campeonato.tuHora', { hora: horaSalaLocal(displayHour) })}`}</span></span>
                                                            </div>
                                                            {div.casterName && (
                                                                <div className="flex items-center gap-1.5 text-gray-300">
                                                                    <span className="text-base">🎙️</span>
                                                                    <span className="font-medium text-white">{div.casterName}</span>
                                                                </div>
                                                            )}
                                                            {div.hostName && (
                                                                <div className="flex items-center gap-1.5 text-gray-300">
                                                                    <span className="text-base">🏠</span>
                                                                    <span>{div.hostName}</span>
                                                                </div>
                                                            )}
                                                            {div.streamUrl && (
                                                                <a
                                                                    href={div.streamUrl}
                                                                    target="_blank"
                                                                    rel="noopener noreferrer"
                                                                    className="flex items-center gap-1.5 text-blue-300 hover:text-blue-100 transition-colors"
                                                                >
                                                                    <span>📺</span>
                                                                    <span className="underline">{t('campeonato.verStream')}</span>
                                                                </a>
                                                            )}
                                                        </div>

                                                        {/* Lista de pilotos */}
                                                        <div className="px-5 py-4">
                                                            {pilots.length === 0 ? (
                                                                <p className="text-gray-500 text-sm text-center py-2">{t('campeonato.salas.sinPilotos')}</p>
                                                            ) : (
                                                                <ul className="space-y-1.5">
                                                                    {pilots.map((driver, idx) => (
                                                                        <li key={driver} className="flex items-center gap-3 py-1.5 px-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors">
                                                                            <span
                                                                                className="w-6 h-6 rounded-full flex items-center justify-center text-xs font-bold text-white flex-shrink-0"
                                                                                style={{ backgroundColor: `${divColor}60`, border: `1px solid ${divColor}50` }}
                                                                            >
                                                                                {idx + 1}
                                                                            </span>
                                                                            <PilotTeamAvatar name={nombreVisible(driver)} aliases={[driver]} />
                                                                            <span className="text-white text-sm font-medium">{nombreVisible(driver)}</span>
                                                                        </li>
                                                                    ))}
                                                                </ul>
                                                            )}
                                                        </div>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}

                                    {/* Pilotos inscritos sin asignar */}
                                    {unassigned.length > 0 && (
                                        <div className="bg-yellow-500/10 border border-yellow-400/30 rounded-xl p-5">
                                            <h3 className="text-yellow-200 font-bold mb-3 flex items-center gap-2">
                                                ⏳ {t('campeonato.salas.pendientes')}
                                                <span className="bg-yellow-500/20 text-yellow-200 text-xs px-2 py-0.5 rounded-full">{unassigned.length}</span>
                                            </h3>
                                            <div className="overflow-x-auto">
                                                <table className="w-full text-sm">
                                                    <thead>
                                                        <tr className="text-left text-xs text-gray-400 border-b border-white/10">
                                                            <th className="pb-2 pr-4">#</th>
                                                            <th className="pb-2 pr-4">GT7 ID</th>
                                                            <th className="pb-2 pr-4">PSN ID</th>
                                                            <th className="pb-2">{t('campeonato.estadoCol')}</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-white/5">
                                                        {unassigned.map((r, idx) => (
                                                            <tr key={r.id || idx} className="hover:bg-white/5">
                                                                <td className="py-2 pr-4 text-gray-500 font-mono text-xs">{idx + 1}</td>
                                                                <td className="py-2 pr-4 text-white font-medium"><span className="flex items-center gap-2"><PilotTeamAvatar name={r.gt7Id || r.name} aliases={[r.psnId, r.name].filter(Boolean)} size="xs" />{nombreVisible(r.gt7Id, r.name, r.psnId) || '—'}</span></td>
                                                                <td className="py-2 pr-4 text-gray-300">{r.psnId || '—'}</td>
                                                                <td className="py-2">
                                                                    <span className="text-yellow-400 text-xs bg-yellow-500/10 px-2 py-0.5 rounded-full">⏳ {t('campeonato.salas.sinSala')}</span>
                                                                </td>
                                                            </tr>
                                                        ))}
                                                    </tbody>
                                                </table>
                                            </div>
                                        </div>
                                    )}

                                    {/* Info de ascenso/descenso */}
                                    {(championship.divisionsConfig.promotionCount > 0 || championship.divisionsConfig.relegationCount > 0) && (
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                                            <h3 className="text-white font-bold mb-3">🔄 {t('campeonato.salas.ascensoDescenso')}</h3>
                                            <div className="flex flex-wrap gap-4 text-sm">
                                                {championship.divisionsConfig.promotionCount > 0 && (
                                                    <div className="flex items-center gap-2">
                                                        <span className="w-3 h-3 rounded-full bg-green-500 inline-block"></span>
                                                        <span className="text-gray-300">{t('campeonato.salas.ascienden', { n: championship.divisionsConfig.promotionCount })}{divisionesOrdenadas.length > 1 && <> {t('campeonato.salas.salvo', { sala: divisionesOrdenadas[0].name })}</>}</span>
                                                    </div>
                                                )}
                                                {championship.divisionsConfig.relegationCount > 0 && (
                                                    <div className="flex items-center gap-2">
                                                        <span className="w-3 h-3 rounded-full bg-red-500 inline-block"></span>
                                                        <span className="text-gray-300">{t('campeonato.salas.descienden', { n: championship.divisionsConfig.relegationCount })}{divisionesOrdenadas.length > 1 && <> {t('campeonato.salas.salvo', { sala: divisionesOrdenadas[divisionesOrdenadas.length - 1].name })}</>}</span>
                                                    </div>
                                                )}
                                            </div>
                                            {(() => {
                                                const rotacion = configRotacion(championship);
                                                const proxima = championship.status !== 'completed' && rotacion.mode !== 'final'
                                                    ? proximaRotacion(championship, tracks) : null;
                                                const h = PLAZO_RECLAMACIONES_HORAS;
                                                const cuando = rotacion.mode === 'cada'
                                                    ? t('campeonato.salas.cuandoCada', { n: rotacion.cadaCarreras, h })
                                                    : rotacion.mode === 'mitad'
                                                        ? t('campeonato.salas.cuandoMitad', { n: Math.floor(tracks.length / 2), h })
                                                        : t('campeonato.salas.cuandoFinal');
                                                // Fecha en la zona horaria de quien mira, con la zona indicada
                                                const fecha = (d) => d.toLocaleString(locale, { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
                                                const nombreSala = (id) => divisionesOrdenadas.find(d => d.id === id)?.name || '—';
                                                const historial = [...(championship.divisionRotations || [])].sort((a, b) => a.corte - b.corte);
                                                return (
                                                    <>
                                                        <p className="text-gray-400 text-xs mt-3">
                                                            {cuando}
                                                            {proxima && <> {t('campeonato.salas.proxima', { n: proxima.corte, pista: proxima.tras?.name || '' })}</>}
                                                            {proxima?.vence && <> {t('campeonato.salas.proximaFecha', { fecha: fecha(proxima.vence) })}</>}
                                                            {rotacion.mode !== 'final' && <> {t('campeonato.salas.conservaPuntos')}</>}
                                                        </p>
                                                        {historial.length > 0 && (
                                                            <div className="mt-4">
                                                                <h4 className="text-white font-semibold text-sm mb-2">{t('campeonato.salas.historial')}</h4>
                                                                <div className="space-y-2">
                                                                    {historial.map(r => {
                                                                        const suben = (r.moves || []).filter(m => m.type === 'promotion');
                                                                        const bajan = (r.moves || []).filter(m => m.type === 'relegation');
                                                                        return (
                                                                            <details key={r.corte} open={r === historial[historial.length - 1]} className="rounded-lg border border-white/10 bg-white/5">
                                                                                <summary className="cursor-pointer flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                                                                                    <span className="text-white">
                                                                                        ✅ {t('campeonato.salas.trasCarrera', { n: r.corte, pista: r.trackName || '' })}
                                                                                        {r.appliedAt && <span className="text-gray-400"> · {fecha(new Date(r.appliedAt))}</span>}
                                                                                    </span>
                                                                                    <span className="text-gray-300 whitespace-nowrap">⬆ {suben.length} · ⬇ {bajan.length}</span>
                                                                                </summary>
                                                                                <div className="grid sm:grid-cols-2 gap-4 px-4 pb-3 text-sm">
                                                                                    {[[t('campeonato.salas.subieron'), suben, 'text-green-300'], [t('campeonato.salas.bajaron'), bajan, 'text-red-300']].map(([titulo, lista, color]) => (
                                                                                        <div key={titulo}>
                                                                                            <p className={`font-semibold mb-1 ${color}`}>{titulo}</p>
                                                                                            {lista.length === 0 ? <p className="text-gray-500">{t('campeonato.salas.ninguno')}</p> : lista.map(m => (
                                                                                                <p key={m.driver} className="text-gray-300 flex items-center gap-2 py-0.5">
                                                                                                    <PilotTeamAvatar name={m.driver} size="xs" />
                                                                                                    <span className="text-white">{nombreVisible(m.driver)}</span>
                                                                                                    <span className="text-gray-400">{nombreSala(m.fromId)} → {nombreSala(m.toId)}</span>
                                                                                                </p>
                                                                                            ))}
                                                                                        </div>
                                                                                    ))}
                                                                                </div>
                                                                            </details>
                                                                        );
                                                                    })}
                                                                </div>
                                                            </div>
                                                        )}
                                                    </>
                                                );
                                            })()}
                                        </div>
                                    )}
                                </div>
                            );
                        })()}

                        {/* TAB: Pre-Qualy */}
                        {activeTab === 'prequaly' && championship?.preQualy?.enabled && (() => {
                            const pq = championship.preQualy;
                            // Una fila por piloto y con su GT7 ID vigente, aunque en los datos
                            // quede alguna con la clave de antes de corregir al inscrito
                            const results = normalizarResultadosPreQualy(pq.results || [], championship.registrations || []);
                            const classified = results.filter(r => r.classified !== false);
                            const notClassified = results.filter(r => r.classified === false);
                            // Mapa driverName → { gt7Id, psnId } desde registrations
                            const pqRegMap = {};
                            (championship.registrations || []).forEach(r => {
                                const key = r.name || r.psnId || r.gt7Id;
                                if (key) pqRegMap[key] = { gt7Id: r.gt7Id || '', psnId: r.psnId || '' };
                            });
                            return (
                                <div className="space-y-6">
                                    <h2 className="text-3xl font-bold text-white flex items-center gap-3">
                                        🎯 Pre-Qualy
                                    </h2>

                                    {/* Info de la sesión */}
                                    <PreQualyInfo
                                        championship={championship}
                                        subtitulo={t('campeonato.prequaly.subtitulo')}
                                        resultados={{ clasificados: classified.length, total: results.length }}
                                    />

                                    {/* Resultados */}
                                    {results.length === 0 ? (
                                        <div className="bg-white/5 border border-white/10 rounded-xl p-10 text-center">
                                            <div className="text-4xl mb-3">⏳</div>
                                            <p className="text-gray-300 font-semibold">{t('campeonato.prequaly.pendientes')}</p>
                                            <p className="text-gray-500 text-sm mt-1">{t('campeonato.prequaly.sePublicaran')}</p>
                                        </div>
                                    ) : (
                                        <div className="space-y-4">
                                            {/* Tabla clasificados */}
                                            <div className="bg-white/5 border border-white/10 rounded-xl overflow-hidden">
                                                <div className="px-5 py-3 border-b border-white/10 flex flex-wrap items-center gap-2">
                                                    <span className="text-green-400 font-bold">✅ {t('campeonato.prequaly.clasificados')}</span>
                                                    <span className="bg-green-500/20 text-green-300 text-xs px-2 py-0.5 rounded-full">{classified.length}</span>
                                                    <BotonCopiarPreQualy
                                                        className="ml-auto"
                                                        texto={() => {
                                                            const nombre = (r) => nombreVisible(pqRegMap[r.driverName]?.gt7Id, r.gt7Id, r.driverName);
                                                            return textoPreQualyWhatsApp({
                                                                campeonato: championship.name,
                                                                circuito: pq.track,
                                                                fecha: getPreQualySessions(championship).map(se => formatDateFull(se.date)).join(' · '),
                                                                clasificados: classified.map(r => ({ nombre: nombre(r), tiempo: r.time })),
                                                                noClasificados: notClassified.map(r => ({ nombre: nombre(r), tiempo: r.time })),
                                                                etiquetas: { clasificados: t('campeonato.prequaly.clasificados'), noClasificados: t('campeonato.prequaly.noClasificados') },
                                                            });
                                                        }}
                                                    />
                                                </div>
                                                <table className="w-full text-sm">
                                                    <thead>
                                                        <tr className="text-left text-xs text-gray-400 border-b border-white/10 bg-white/5">
                                                            <th className="px-5 py-2 w-10">{t('campeonato.pos')}</th>
                                                            <th className="px-5 py-2">GT7 ID</th>
                                                            <th className="px-5 py-2">PSN ID</th>
                                                            <th className="px-5 py-2 text-right">{t('campeonato.tiempo')}</th>
                                                        </tr>
                                                    </thead>
                                                    <tbody className="divide-y divide-white/5">
                                                        {classified.map((r, idx) => {
                                                            const info = pqRegMap[r.driverName] || {};
                                                            const gt7Id = nombreVisible(info.gt7Id, r.gt7Id, r.driverName);
                                                            const psnId = info.psnId || '—';
                                                            return (
                                                                <tr key={idx} className={`hover:bg-white/5 transition-colors ${idx < 3 ? 'bg-yellow-500/5' : ''}`}>
                                                                    <td className="px-5 py-3">
                                                                        {idx === 0 && <span className="text-yellow-400 font-bold">🥇</span>}
                                                                        {idx === 1 && <span className="text-gray-300 font-bold">🥈</span>}
                                                                        {idx === 2 && <span className="text-orange-400 font-bold">🥉</span>}
                                                                        {idx > 2 && <span className="text-gray-500 font-mono">{idx + 1}</span>}
                                                                    </td>
                                                                    <td className="px-5 py-3 text-white font-medium"><span className="flex items-center gap-2"><PilotTeamAvatar name={gt7Id} aliases={[r.driverName]} size="xs" />{gt7Id}</span></td>
                                                                    <td className="px-5 py-3 text-gray-300">{psnId}</td>
                                                                    <td className="px-5 py-3 text-right font-mono text-yellow-300">
                                                                        {r.fromPreviousEdition && <span className="mr-2 font-sans text-[11px] text-emerald-300" title={t('campeonato.prequaly.edAnteriorTitulo')}>🔁 {t('campeonato.prequaly.edAnterior')}</span>}
                                                                        {r.time || '—'}
                                                                    </td>
                                                                </tr>
                                                            );
                                                        })}
                                                    </tbody>
                                                </table>
                                            </div>

                                            {/* No clasificados */}
                                            {notClassified.length > 0 && (
                                                <div className="bg-white/5 border border-red-400/20 rounded-xl overflow-hidden">
                                                    <div className="px-5 py-3 border-b border-white/10 flex items-center gap-2">
                                                        <span className="text-red-400 font-bold">❌ {t('campeonato.prequaly.noClasificados')}</span>
                                                        <span className="bg-red-500/20 text-red-300 text-xs px-2 py-0.5 rounded-full">{notClassified.length}</span>
                                                    </div>
                                                    <div className="divide-y divide-white/5">
                                                        {notClassified.map((r, idx) => {
                                                            const info = pqRegMap[r.driverName] || {};
                                                            const gt7Id = nombreVisible(info.gt7Id, r.gt7Id, r.driverName);
                                                            const psnId = info.psnId || '—';
                                                            return (
                                                                <div key={idx} className="px-5 py-3 flex items-center justify-between gap-4">
                                                                    <span className="text-gray-400 font-medium flex items-center gap-2"><PilotTeamAvatar name={gt7Id} aliases={[r.driverName]} size="xs" />{gt7Id}</span>
                                                                    <span className="text-gray-500 text-xs">{psnId}</span>
                                                                    <span className="text-gray-600 font-mono text-sm ml-auto">{r.time || '—'}</span>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            );
                        })()}

                        {/* TAB: Sanciones (público) */}
                        {activeTab === 'cars' && championship?.carUsageTracking?.enabled && (
                            <CarUsageTab
                                championship={championship}
                                tracks={tracksFusionados}
                                divisions={divisionsFusionadas}
                                gt7Map={driverGt7Map}
                            />
                        )}

                        {activeTab === 'penalties' && championship.penaltiesConfig?.enabled && (
                            <div>
                                <h2 className="text-3xl font-bold text-white mb-6 flex items-center gap-3">
                                    ⚠️ {t('campeonato.sanciones.titulo')}
                                </h2>

                                {/* Botón enviar reclamación — siempre al inicio del tab */}
                                {championship.penaltiesConfig?.allowClaims && (
                                    <div className="mb-6 bg-gradient-to-br from-orange-600/20 to-red-600/20 border border-orange-400/30 rounded-xl p-6 text-center">
                                        <h3 className="text-white font-bold text-lg mb-2">📩 {t('campeonato.sanciones.vistesInfraccion')}</h3>
                                        <p className="text-gray-300 text-sm mb-4">{t('campeonato.sanciones.reporta')}</p>
                                        <button
                                            onClick={() => setShowClaimForm(true)}
                                            className="bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-700 hover:to-red-700 text-white px-6 py-3 rounded-lg font-bold transition-all"
                                        >
                                            📩 {t('campeonato.sanciones.realizarReclamacion')}
                                        </button>
                                    </div>
                                )}

                                {penalties.filter(p => isPenaltyCounting(p)).length === 0 ? (
                                    <div className="bg-white/5 border border-white/10 rounded-xl p-8 text-center">
                                        <div className="text-4xl mb-3">✅</div>
                                        <p className="text-gray-400">{t('campeonato.sanciones.sinSanciones')}</p>
                                    </div>
                                ) : (
                                    <div className="space-y-3">
                                        {penalties.filter(p => isPenaltyCounting(p)).map(penalty => {
                                            const severityConfig = SEVERITY_CONFIG[penalty.severity] || SEVERITY_CONFIG.minor;
                                            return (
                                                <div key={penalty.id}
                                                    className={`bg-white/5 border rounded-xl p-4 ${severityConfig.border}`}>
                                                    <div className="flex items-start justify-between gap-3">
                                                        <div>
                                                            <div className="flex items-center gap-2 flex-wrap mb-1">
                                                                <span className="text-white font-bold">{nombreVisible(penalty.driverName)}</span>
                                                                <span className={`text-xs px-2 py-0.5 rounded ${severityConfig.bg} ${severityConfig.color}`}>
                                                                    {t(`sanciones.gravedad.${penalty.severity in SEVERITY_CONFIG ? penalty.severity : 'minor'}`)}
                                                                </span>
                                                                {penalty.status === 'appealed' && (
                                                                    <span className="text-xs px-2 py-0.5 rounded bg-purple-500/20 text-purple-300">
                                                                        ⚖️ {t('campeonato.sanciones.enDisputa')}
                                                                    </span>
                                                                )}
                                                            </div>
                                                            <div className="text-white text-sm">{textoSancion(penalty, lang)}</div>
                                                            {penalty.description && <div className="text-gray-400 text-xs mt-1">{penalty.description}</div>}
                                                            <div className="flex items-center gap-4 mt-2 text-xs text-gray-500">
                                                                {penalty.trackName && <span>🏁 R{penalty.round} - {penalty.trackName}</span>}
                                                                <span>📅 {new Date(penalty.appliedAt).toLocaleDateString(locale)}</span>
                                                            </div>
                                                        </div>
                                                        <div className="text-right flex-shrink-0">
                                                            <EfectoSancion penalty={penalty} compacto />
                                                        </div>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}

                                {/* Reclamaciones en estudio: se publican al presentarse para que
                                    el acusado pueda dar su versión antes de que se resuelva
                                    (reglamento 6.6.3 y 8.3.1). */}
                                {championship.penaltiesConfig?.allowClaims && (() => {
                                    const enEstudio = claims
                                        .filter(c => ESTADOS_EN_ESTUDIO.includes(c.status || 'pending'))
                                        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
                                    if (enEstudio.length === 0) return null;
                                    return (
                                        <div className="mt-8">
                                            <h3 className="text-xl font-bold text-white mb-1 flex items-center gap-2">
                                                🔎 {t('campeonato.sanciones.enEstudio')}
                                            </h3>
                                            <p className="text-gray-400 text-sm mb-4">{t('campeonato.sanciones.enEstudioTexto', { h: PLAZO_DESCARGO_HORAS })}</p>
                                            <div className="space-y-3">
                                                {enEstudio.map(claim => {
                                                    const plazo = plazoDescargo(claim);
                                                    const faltan = acusadosSinDescargo(claim, defenses);
                                                    return (
                                                        <div key={claim.id} className="rounded-xl p-4 border bg-yellow-900/10 border-yellow-400/30">
                                                            <div className="flex items-center gap-2 flex-wrap mb-1">
                                                                <span className="text-xs px-2 py-0.5 rounded font-semibold bg-yellow-500/20 text-yellow-200">
                                                                    {plazo.abierto
                                                                        ? t('campeonato.reclamacion.plazoDescargo', { fecha: plazo.vence.toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })
                                                                        : t('campeonato.reclamacion.plazoCerrado')}
                                                                </span>
                                                                <span className="text-white font-bold text-sm">
                                                                    {nombreVisible(claim.reporterName)} → {(claim.accusedNames?.length > 0 ? claim.accusedNames : [claim.accusedName]).map(n => nombreVisible(n)).join(', ')}
                                                                </span>
                                                            </div>
                                                            {claim.trackName && (
                                                                <div className="text-gray-400 text-xs mb-1">
                                                                    🏁 R{claim.round} - {claim.trackName}
                                                                    {claim.lap && ` • ${t('campeonato.vuelta', { n: claim.lap })}`}
                                                                </div>
                                                            )}
                                                            <p className="text-gray-300 text-sm">{claim.description}</p>
                                                            <EnlacesVideo urls={claim.evidence} />
                                                            <ListaDescargos descargos={descargosDe(claim, defenses)} t={t} nombreVisible={nombreVisible} />
                                                            {!plazo.abierto && faltan.length > 0 && descargosDe(claim, defenses).length > 0 && (
                                                                <p className="text-gray-500 text-xs mt-2">{t('campeonato.reclamacion.sinDescargo', { nombres: faltan.map(n => nombreVisible(n)).join(', ') })}</p>
                                                            )}
                                                            {plazo.abierto && faltan.length > 0 && (
                                                                <button
                                                                    onClick={() => setDefenseFormClaim(claim)}
                                                                    className="mt-3 text-sm px-4 py-2 bg-orange-600/80 hover:bg-orange-600 text-white rounded-lg font-semibold transition-all"
                                                                >
                                                                    🛡️ {t('campeonato.reclamacion.presentarDescargo')}
                                                                </button>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    );
                                })()}

                                {/* Historial de reclamaciones resueltas — CA-3.15: cadena
                                    cronológica completa (reclamación → resolución →
                                    alegación → resolución de la alegación), sin pisar
                                    ninguna motivación. CA-3.17: fecha+hora de resolución,
                                    plazo restante y acceso al formulario de alegación. */}
                                {championship.penaltiesConfig?.allowClaims && (() => {
                                    const resolved = claims.filter(c =>
                                        ['accepted', 'rejected', 'appealed', 'upheld', 'overturned'].includes(c.status));
                                    if (resolved.length === 0) return null;
                                    const appealWindowHours = championship.penaltiesConfig?.appealWindowHours || 48;
                                    const allowAppeals = championship.penaltiesConfig?.allowAppeals === true;
                                    const isRejectedLike = (status) => status === 'rejected';
                                    return (
                                        <div className="mt-8">
                                            <h3 className="text-xl font-bold text-white mb-4 flex items-center gap-2">
                                                📩 {t('campeonato.sanciones.resueltas')}
                                            </h3>
                                            <div className="space-y-3">
                                                {resolved
                                                    .slice()
                                                    .sort((a, b) => new Date(b.resolvedAt || b.createdAt) - new Date(a.resolvedAt || a.createdAt))
                                                    .map(claim => {
                                                        const claimAppeals = appeals.filter(a => a.claimId === claim.id);
                                                        const windowStatus = getAppealWindowStatus(claim, appealWindowHours);
                                                        const eligible = getEligibleAppellants(claim);
                                                        const canAppeal = allowAppeals
                                                            && windowStatus.claimable
                                                            && eligible.length > 0
                                                            && eligible.some(name => !claimAppeals.some(a => a.appellantName === name))
                                                            && !['appealed', 'upheld', 'overturned'].includes(claim.status);
                                                        return (
                                                            <div
                                                                key={claim.id}
                                                                className={`rounded-xl p-4 border ${isRejectedLike(claim.status)
                                                                    ? 'bg-red-900/20 border-red-400/30'
                                                                    : 'bg-green-900/20 border-green-400/30'
                                                                    }`}
                                                            >
                                                                <div className="flex items-start justify-between gap-3">
                                                                    <div className="flex-1">
                                                                        <div className="flex items-center gap-2 flex-wrap mb-1">
                                                                            <span className={`text-xs px-2 py-0.5 rounded font-semibold ${isRejectedLike(claim.status) ? 'bg-red-500/20 text-red-300' : 'bg-green-500/20 text-green-300'}`}>
                                                                                {t(`campeonato.reclamacion.estado.${claim.status}`)}
                                                                            </span>
                                                                            <span className="text-white font-bold text-sm">
                                                                                {nombreVisible(claim.reporterName)} → {(claim.accusedNames?.length > 0 ? claim.accusedNames : [claim.accusedName]).map(n => nombreVisible(n)).join(', ')}
                                                                            </span>
                                                                        </div>
                                                                        {claim.trackName && (
                                                                            <div className="text-gray-400 text-xs mb-1">
                                                                                🏁 R{claim.round} - {claim.trackName}
                                                                                {claim.lap && ` • ${t('campeonato.vuelta', { n: claim.lap })}`}
                                                                            </div>
                                                                        )}
                                                                        <p className="text-gray-300 text-sm">{claim.description}</p>
                                                                        <ListaDescargos descargos={descargosDe(claim, defenses)} t={t} nombreVisible={nombreVisible} />
                                                                        {claim.resolution && (
                                                                            <div className={`mt-2 p-2 rounded text-xs ${isRejectedLike(claim.status) ? 'bg-red-500/10 text-red-200' : 'bg-green-500/10 text-green-200'}`}>
                                                                                💬 <strong>{t('campeonato.reclamacion.resolucion')}:</strong> {claim.resolution}
                                                                            </div>
                                                                        )}
                                                                        <div className="text-gray-500 text-xs mt-2">
                                                                            📅 {new Date(claim.resolvedAt || claim.createdAt).toLocaleString(locale)}
                                                                            {allowAppeals && windowStatus.claimable && (
                                                                                <span className="ml-2 text-orange-300">· {t('campeonato.reclamacion.quedanHoras', { h: Math.floor(windowStatus.hoursRemaining) })}</span>
                                                                            )}
                                                                        </div>

                                                                        {/* Cadena de alegaciones sobre esta reclamación */}
                                                                        {claimAppeals.length > 0 && (
                                                                            <div className="mt-3 pl-3 border-l-2 border-purple-500/30 space-y-2">
                                                                                {claimAppeals.map(appeal => (
                                                                                    <div key={appeal.id} className="text-xs">
                                                                                        <div className="text-purple-300 font-semibold">
                                                                                            ⚖️ {t('campeonato.reclamacion.alegacionDe', { nombre: nombreVisible(appeal.appellantName) })} — {t(`campeonato.reclamacion.estadoAlegacion.${appeal.status}`)}
                                                                                        </div>
                                                                                        <div className="text-gray-400">{appeal.reason}</div>
                                                                                        {appeal.resolution && (
                                                                                            <div className="text-gray-300 mt-1">💬 {appeal.resolution}</div>
                                                                                        )}
                                                                                    </div>
                                                                                ))}
                                                                            </div>
                                                                        )}

                                                                        {canAppeal && (
                                                                            <button
                                                                                onClick={() => setAppealFormClaim(claim)}
                                                                                className="mt-3 text-xs px-3 py-1.5 bg-orange-600/80 hover:bg-orange-600 text-white rounded-lg font-semibold transition-all"
                                                                            >
                                                                                ⚖️ {t('campeonato.reclamacion.alegar')}
                                                                            </button>
                                                                        )}
                                                                    </div>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                            </div>
                                        </div>
                                    );
                                })()}
                            </div>
                        )}

                        {/* TAB: Información */}
                        {activeTab === 'info' && (
                            <div>
                                <h2 className="text-3xl font-bold text-white mb-6 flex items-center gap-3">
                                    ℹ️ {t('campeonato.info.titulo')}
                                </h2>
                                <div className="space-y-6">
                                    <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                        <h3 className="text-xl font-bold text-white mb-4">📋 {t('campeonato.info.detalles')}</h3>
                                        <div className="grid md:grid-cols-2 gap-4">
                                            <div>
                                                <div className="text-gray-400 text-sm mb-1">{t('campeonato.info.nombreCompleto')}</div>
                                                <div className="text-white font-semibold">{championship.name}</div>
                                            </div>
                                            <div>
                                                <div className="text-gray-400 text-sm mb-1">{t('campeonato.info.nombreCorto')}</div>
                                                <div className="text-white font-semibold">{championship.shortName}</div>
                                            </div>
                                            <div>
                                                <div className="text-gray-400 text-sm mb-1">{t('campeonato.info.temporada')}</div>
                                                <div className="text-white font-semibold">{championship.season}</div>
                                            </div>
                                            <div>
                                                <div className="text-gray-400 text-sm mb-1">{t('campeonato.estadoCol')}</div>
                                                <div className="text-white font-semibold">{STATUS_LABELS[championship.status] ? t(`campeonato.estadoCampeonato.${championship.status}`) : championship.status}</div>
                                            </div>
                                            {championship.startDate && (
                                                <div>
                                                    <div className="text-gray-400 text-sm mb-1">{t('campeonato.info.inicio')}</div>
                                                    <div className="text-white font-semibold">{formatDateFull(championship.startDate, locale)}</div>
                                                </div>
                                            )}
                                            {championship.endDate && (
                                                <div>
                                                    <div className="text-gray-400 text-sm mb-1">{t('campeonato.info.fin')}</div>
                                                    <div className="text-white font-semibold">{formatDateFull(championship.endDate, locale)}</div>
                                                </div>
                                            )}
                                        </div>
                                        {championship.description && (
                                            <div className="mt-4 pt-4 border-t border-white/10">
                                                <div className="text-gray-400 text-sm mb-2">{t('campeonato.info.descripcion')}</div>
                                                <div className="text-white">{championship.description}</div>
                                            </div>
                                        )}
                                    </div>

                                    {championship.categories && championship.categories.length > 0 && (
                                        <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                            <h3 className="text-xl font-bold text-white mb-4">🏎️ {t('campeonato.info.categorias')}</h3>
                                            <div className="flex flex-wrap gap-2">
                                                {championship.categories.map((cat, idx) => (
                                                    <span
                                                        key={idx}
                                                        className="bg-blue-600/30 border border-blue-400/50 text-blue-200 px-3 py-1 rounded-full font-semibold"
                                                    >
                                                        {categoryLabel(cat)}
                                                    </span>
                                                ))}
                                            </div>
                                        </div>
                                    )}

                                    <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                        <h3 className="text-xl font-bold text-white mb-4">⚙️ {t('campeonato.info.configuracion')}</h3>
                                        <div className="space-y-3">
                                            <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                <span className="text-gray-300">{t('campeonato.info.tipo')}</span>
                                                <span className="text-white font-semibold">
                                                    {championship.settings?.isTeamChampionship ? t('campeonato.porEquipos') : t('campeonato.individual')}
                                                </span>
                                            </div>
                                            {championship.settings?.isTeamChampionship && championship.settings?.maxTeams && (
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.maxEquipos')}</span>
                                                    <span className="text-white font-semibold">{championship.settings.maxTeams}</span>
                                                </div>
                                            )}
                                            {championship.settings?.isTeamChampionship && championship.settings?.maxDriversPerTeam && (
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.pilotosEquipo')}</span>
                                                    <span className="text-white font-semibold">{championship.settings.maxDriversPerTeam}</span>
                                                </div>
                                            )}
                                            {championship.divisionsConfig?.enabled && championship.divisionsConfig?.maxDriversPerDivision && (
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.maxDivision')}</span>
                                                    <span className="text-white font-semibold">{championship.divisionsConfig.maxDriversPerDivision}</span>
                                                </div>
                                            )}
                                        </div>
                                    </div>

                                    {championship.penaltiesConfig?.enabled && (
                                        <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                            <h3 className="text-xl font-bold text-white mb-4">⚠️ {t('campeonato.info.sistemaSanciones')}</h3>
                                            <div className="space-y-3">
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.reclamacionesPublicas')}</span>
                                                    <span className="text-white font-semibold">
                                                        {championship.penaltiesConfig.allowClaims ? t('campeonato.info.activas') : t('campeonato.info.desactivadas')}
                                                    </span>
                                                </div>
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.umbralAmonestaciones')}</span>
                                                    <span className="text-white font-semibold">{championship.penaltiesConfig.warningThreshold ?? 8}</span>
                                                </div>
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.autoDeduccion')}</span>
                                                    <span className="text-white font-semibold">-{championship.penaltiesConfig.autoPointsPenalty ?? 10} pts</span>
                                                </div>
                                                <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                    <span className="text-gray-300">{t('campeonato.info.umbralDsq')}</span>
                                                    <span className="text-white font-semibold">{championship.penaltiesConfig.autoDisqualifyThreshold ?? 16}</span>
                                                </div>
                                                {Array.isArray(championship.penaltiesConfig.presets) && (
                                                    <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                        <span className="text-gray-300">{t('campeonato.info.presets')}</span>
                                                        <span className="text-white font-semibold">
                                                            {championship.penaltiesConfig.presets.filter(p => p.active).length}
                                                        </span>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    )}

                                    {championship.settings?.pointsSystem && typeof championship.settings.pointsSystem === 'object' && (
                                        <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                            <h3 className="text-xl font-bold text-white mb-4">🎯 {t('campeonato.info.sistemaPuntos')}</h3>

                                            {/* Puntos de Carrera */}
                                            {championship.settings.pointsSystem.race && (
                                                <div className="mb-6">
                                                    <h4 className="text-lg font-semibold text-white mb-3">🏁 {t('campeonato.info.carrera')}</h4>
                                                    <div className="grid grid-cols-4 sm:grid-cols-8 md:grid-cols-10 gap-2">
                                                        {Object.entries(championship.settings.pointsSystem.race)
                                                            .sort(([a], [b]) => Number(a) - Number(b))
                                                            .map(([position, points]) => (
                                                                <div key={position} className="bg-white/5 rounded-lg p-2 text-center">
                                                                    <div className="text-gray-400 text-xs">P{position}</div>
                                                                    <div className="text-white font-bold">{points}</div>
                                                                </div>
                                                            ))
                                                        }
                                                    </div>
                                                </div>
                                            )}

                                            {/* Puntos de Qualifying */}
                                            {championship.settings.pointsSystem.qualifying?.enabled && (
                                                <div className="mb-6 pt-4 border-t border-white/10">
                                                    <h4 className="text-lg font-semibold text-white mb-3">⏱️ Qualifying</h4>
                                                    <div className="grid grid-cols-3 gap-3">
                                                        {Object.entries(championship.settings.pointsSystem.qualifying.positions || {})
                                                            .sort(([a], [b]) => Number(a) - Number(b))
                                                            .map(([position, points]) => (
                                                                <div key={position} className="bg-blue-600/20 border border-blue-400/30 rounded-lg p-3 text-center">
                                                                    <div className="text-blue-200 text-sm mb-1">
                                                                        {position === '1' ? '🥇' : position === '2' ? '🥈' : '🥉'} P{position}
                                                                    </div>
                                                                    <div className="text-white font-bold text-lg">+{points} pts</div>
                                                                </div>
                                                            ))
                                                        }
                                                    </div>
                                                </div>
                                            )}

                                            {/* Vuelta Rápida */}
                                            {championship.settings.pointsSystem.fastestLap?.enabled && (
                                                <div className="pt-4 border-t border-white/10">
                                                    <h4 className="text-lg font-semibold text-white mb-3">⚡ {t('campeonato.vueltaRapidaTitulo')}</h4>
                                                    <div className="bg-purple-600/20 border border-purple-400/30 rounded-lg p-4 max-w-xs">
                                                        <div className="flex items-center justify-between">
                                                            <span className="text-purple-200">{t('campeonato.info.bonificacion')}</span>
                                                            <span className="text-white font-bold text-lg">+{championship.settings.pointsSystem.fastestLap.points} pts</span>
                                                        </div>
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {/* Reglamentación */}
                                    {!isRegulationsEmpty(championship.regulations, championship.regulationsFormat) && (
                                        <div id="reglamento" className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                            <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                                                <h3 className="text-xl font-bold text-white">📜 {t('campeonato.info.reglamentacion')}</h3>
                                                <RegulationsPdfButton championship={championship} compact />
                                            </div>
                                            <div className="bg-white/5 rounded-lg p-4">
                                                <RegulationsView regulations={championship.regulations} format={championship.regulationsFormat} />
                                            </div>
                                        </div>
                                    )}

                                    {/* Tracking de Autos */}
                                    {championship.carUsageTracking?.enabled && (() => {
                                        const cat = championship.carUsageTracking;
                                        const isFixed = cat.mode === 'fixed';
                                        const deadline = !isFixed && cat.declarationDeadline ? new Date(cat.declarationDeadline + 'T23:59:59') : null;
                                        const deadlinePassed = Boolean(deadline) && hoyEnEspana() > cat.declarationDeadline;
                                        // Los pilotos se inscriben sin cuenta, así que normalmente
                                        // no hay sesión con la que reconocerlos: el botón se muestra
                                        // a cualquier visitante mientras haya inscritos, y es dentro
                                        // del modal donde el piloto se identifica.
                                        const eligible = flatRegs.filter(r =>
                                            inscripcionCuenta(r, championship)
                                        );
                                        const myReg = currentUser
                                            ? eligible.find(r =>
                                                r.gt7Id === currentUser.displayName || r.psnId === currentUser.displayName || r.email === currentUser.email
                                            )
                                            : null;
                                        const hasDeclared = !isFixed && (myReg?.declaredCars || []).length > 0;
                                        const declaredCount = eligible.filter(r => (r.declaredCars || []).length > 0).length;

                                        return (
                                            <div className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-xl p-6 border border-white/10">
                                                <div className="flex items-start justify-between mb-4">
                                                    <h3 className="text-xl font-bold text-white">🚗 {t('campeonato.autos.titulo')}</h3>
                                                    {!isFixed && eligible.length > 0 && (
                                                        <button
                                                            onClick={() => setShowCarDeclaration(true)}
                                                            className={`px-3 py-1.5 text-sm rounded-lg font-medium transition-colors ${deadlinePassed ? 'bg-gray-600 hover:bg-gray-700 text-gray-200' : hasDeclared ? 'bg-green-600 hover:bg-green-700 text-white' : 'bg-orange-600 hover:bg-orange-700 text-white'}`}
                                                        >
                                                            {deadlinePassed ? t('campeonato.autos.verDeclaraciones') : hasDeclared ? t('campeonato.autos.editarDeclaracion') : t('campeonato.autos.declarar')}
                                                        </button>
                                                    )}
                                                </div>

                                                {isFixed ? (
                                                    <div className="space-y-3">
                                                        <div className="flex items-center gap-2 p-3 bg-blue-900/20 border border-blue-500/20 rounded-lg">
                                                            <span className="text-blue-300 text-sm">🔒 {t('campeonato.autos.catalogoFijo')}</span>
                                                        </div>
                                                        <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                            <span className="text-gray-300">{t('campeonato.autos.maxUsos')}</span>
                                                            <span className="text-white font-semibold">{t('campeonato.carreras', { n: cat.maxUsesPerCar })}</span>
                                                        </div>
                                                        {(cat.carCatalog || []).length > 0 && (
                                                            <div className="p-3 bg-white/5 rounded-lg">
                                                                <p className="text-gray-300 text-sm font-medium mb-2">{t('campeonato.autos.delCatalogo')}:</p>
                                                                <div className="flex flex-wrap gap-1.5">
                                                                    {cat.carCatalog.map((car, i) => (
                                                                        <span key={i} className="px-2 py-0.5 bg-white/10 border border-white/20 text-white text-xs rounded-full">🏎️ {car}</span>
                                                                    ))}
                                                                </div>
                                                            </div>
                                                        )}
                                                        <p className="text-gray-400 text-xs">
                                                            {t('campeonato.autos.fueraCatalogo')}
                                                        </p>
                                                    </div>
                                                ) : (
                                                    <div className="space-y-3">
                                                        <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                            <span className="text-gray-300">{t('campeonato.autos.distintos')}</span>
                                                            <span className="text-white font-semibold">{cat.maxCarsPerDriver ?? 3}</span>
                                                        </div>
                                                        <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                            <span className="text-gray-300">{t('campeonato.autos.maxUsos')}</span>
                                                            <span className="text-white font-semibold">{t('campeonato.carreras', { n: cat.maxUsesPerCar })}</span>
                                                        </div>
                                                        {deadline && (
                                                            <div className={`flex items-center justify-between p-3 rounded-lg ${deadlinePassed ? 'bg-red-900/20 border border-red-500/20' : 'bg-blue-900/20 border border-blue-500/20'}`}>
                                                                <span className="text-gray-300">{t('campeonato.autos.plazo')}</span>
                                                                <span className={`font-semibold text-sm ${deadlinePassed ? 'text-red-300' : 'text-blue-300'}`}>
                                                                    {deadlinePassed ? `⛔ ${t('campeonato.autos.vencido')} — ` : '📅 '}{deadline.toLocaleDateString(locale)}
                                                                </span>
                                                            </div>
                                                        )}
                                                        {resumenLimitadores(cat.limitadores) && (
                                                            <div className="flex items-center justify-between gap-3 p-3 bg-orange-900/20 border border-orange-500/20 rounded-lg">
                                                                <span className="text-gray-300">🔧 {t('campeonato.autos.limitadores')}</span>
                                                                <span className="text-orange-200 text-sm font-semibold text-right">{resumenLimitadores(cat.limitadores, lang)}</span>
                                                            </div>
                                                        )}
                                                        {(cat.excludedCars || []).length > 0 && (
                                                            <div className="p-3 bg-red-900/20 border border-red-500/20 rounded-lg">
                                                                <p className="text-red-200 text-sm font-medium mb-2">🚫 {t('campeonato.autos.noPermitidos')}:</p>
                                                                <div className="flex flex-wrap gap-1.5">
                                                                    {cat.excludedCars.map(car => (
                                                                        <span key={car} className="px-2 py-0.5 bg-red-900/40 border border-red-500/30 text-red-100 text-xs rounded-full">{car}</span>
                                                                    ))}
                                                                </div>
                                                            </div>
                                                        )}
                                                        {eligible.length > 0 && (
                                                            <div className="flex items-center justify-between p-3 bg-white/5 rounded-lg">
                                                                <span className="text-gray-300">{t('campeonato.autos.yaDeclararon')}</span>
                                                                <span className={`font-semibold ${declaredCount === eligible.length ? 'text-green-400' : 'text-orange-400'}`}>
                                                                    {declaredCount} / {eligible.length}
                                                                </span>
                                                            </div>
                                                        )}
                                                        {myReg && hasDeclared && (
                                                            <div className="p-3 bg-green-900/20 border border-green-500/20 rounded-lg">
                                                                <p className="text-green-300 text-sm font-medium mb-1">✅ {t('campeonato.autos.tusAutos')}:</p>
                                                                <div className="flex flex-wrap gap-1">
                                                                    {myReg.declaredCars.map((car, i) => (
                                                                        <span key={i} className="px-2 py-0.5 bg-green-800/40 text-green-200 text-xs rounded-full">🏎️ {car}</span>
                                                                    ))}
                                                                </div>
                                                            </div>
                                                        )}

                                                        {/* Declaraciones de todos: los pilotos no tienen cuenta, así que
                                                            sin esta lista no había forma de comprobar lo declarado sin
                                                            reabrir el modal y volver a identificarse. Además da
                                                            transparencia: cada uno ve con qué corren los demás. */}
                                                        {declaredCount > 0 && (
                                                            <details className="bg-white/5 rounded-lg">
                                                                <summary className="p-3 cursor-pointer text-gray-300 hover:text-white text-sm select-none">
                                                                    🏎️ {t('campeonato.autos.verDeclarados', { n: declaredCount })}
                                                                </summary>
                                                                <div className="px-3 pb-3 space-y-2 max-h-72 overflow-y-auto">
                                                                    {eligible
                                                                        .filter(r => (r.declaredCars || []).length > 0)
                                                                        .map(r => (
                                                                            <div key={r.id} className="border-t border-white/10 pt-2">
                                                                                <p className="text-white text-sm font-medium flex items-center gap-2 flex-wrap">
                                                                                    <PilotTeamAvatar name={r.gt7Id || r.psnId || r.name} aliases={[r.psnId, r.name].filter(Boolean)} size="xs" />
                                                                                    {nombreVisible(r.gt7Id, r.psnId, r.name)}
                                                                                    {r.teamName && <span className="text-gray-400 font-normal"> — {r.teamName}</span>}
                                                                                </p>
                                                                                <div className="flex flex-wrap gap-1 mt-1">
                                                                                    {r.declaredCars.map((car, i) => (
                                                                                        <span key={i} className="px-2 py-0.5 bg-white/10 border border-white/20 text-gray-200 text-xs rounded-full">{car}</span>
                                                                                    ))}
                                                                                </div>
                                                                            </div>
                                                                        ))}
                                                                </div>
                                                            </details>
                                                        )}
                                                        <p className="text-gray-400 text-xs">
                                                            {t('campeonato.autos.maxUsosTexto', { n: cat.maxUsesPerCar })}
                                                        </p>
                                                    </div>
                                                )}
                                            </div>
                                        );
                                    })()}

                                    {/* Pre-Qualy */}
                                    {championship.preQualy?.enabled && (
                                        <div className="space-y-4">
                                            <PreQualyInfo championship={championship} />
                                            {/* Lista de inscritos para Pre-Qualy */}
                                            {(() => {
                                                const registrations = championship.registrations || [];
                                                const eligible = registrations.filter(r =>
                                                    inscripcionCuenta(r, championship)
                                                );
                                                if (eligible.length === 0) return null;
                                                return (
                                                    <div>
                                                        <div className="text-gray-400 text-xs font-semibold uppercase tracking-wider mb-2 flex items-center justify-between">
                                                            <span>📋 {t('campeonato.prequaly.lista', { n: eligible.length })}</span>
                                                            {championship?.divisionsConfig?.enabled && (
                                                                <span className="text-purple-300 normal-case font-normal">{t('campeonato.prequaly.determinaSalas')}</span>
                                                            )}
                                                        </div>
                                                        <div className="space-y-2">
                                                            {eligible.map((r, idx) => {
                                                                const divAssigned = divisions.find(d => (d.drivers || []).some(n => canonPiloto(n) === canonPiloto(r.gt7Id || r.psnId || r.name)));
                                                                return (
                                                                    <div key={r.id || idx} className="flex items-center gap-3 bg-white/5 hover:bg-white/8 rounded-lg px-3 py-2.5 transition-colors">
                                                                        <span className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold text-white bg-purple-600/50 flex-shrink-0">
                                                                            {idx + 1}
                                                                        </span>
                                                                        <div className="flex-1 min-w-0">
                                                                            <span className="text-white font-medium text-sm inline-flex items-center gap-2 align-middle"><PilotTeamAvatar name={r.gt7Id} aliases={[r.psnId, r.name].filter(Boolean)} size="xs" />{nombreVisible(r.gt7Id, r.psnId, r.name)}</span>
                                                                            {r.psnId && <span className="text-gray-500 text-xs ml-2">{r.psnId}</span>}
                                                                        </div>
                                                                        {divAssigned ? (
                                                                            <span
                                                                                className="text-xs px-2 py-0.5 rounded-full font-semibold flex-shrink-0"
                                                                                style={{ backgroundColor: `${divAssigned.color || '#f97316'}25`, color: divAssigned.color || '#f97316', border: `1px solid ${divAssigned.color || '#f97316'}40` }}
                                                                            >
                                                                                {divAssigned.name}
                                                                            </span>
                                                                        ) : championship?.divisionsConfig?.enabled ? (
                                                                            <span className="text-xs px-2 py-0.5 rounded-full bg-gray-600/30 text-gray-400 border border-gray-600/30 flex-shrink-0">
                                                                                {t('campeonato.prequaly.porAsignar')}
                                                                            </span>
                                                                        ) : null}
                                                                    </div>
                                                                );
                                                            })}
                                                        </div>
                                                    </div>
                                                );
                                            })()}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}
                    </div>

                    {/* Sidebar - 1 column */}
                    <div className="lg:col-span-1 min-w-0">
                        <div className="sticky top-24 space-y-6">
                            {/* Próximo evento: Pre-Qualy si está pendiente, si no la carrera */}
                            {nextEvent && (() => {
                                const esPq = nextEvent.tipo === 'prequaly';
                                const pista = nextEvent.track;
                                // La Pre-Qualy tiene hora propia y puede ser una franja
                                const ventana = esPq
                                    ? (nextEvent.sesion ? { desde: nextEvent.sesion.desde, hasta: nextEvent.sesion.hasta } : getPreQualyTime(championship))
                                    : null;
                                const hora = esPq ? ventana.desde : getRaceTime(championship, pista);
                                // En una franja se convierten inicio y fin, no solo el inicio
                                const ventanaLocal = esPq ? localTimeWindow(nextEvent.date, ventana) : null;
                                const local = esPq
                                    ? (ventanaLocal && formatTimeWindow(ventanaLocal, lang).replace(/h$/, ''))
                                    : localRaceTime(nextEvent.date, hora);
                                return (
                                    <div className={`rounded-xl p-6 shadow-xl bg-gradient-to-br ${esPq ? 'from-purple-600 to-indigo-700' : 'from-orange-600 to-red-600'}`}>
                                        <h3 className="text-white font-bold text-lg mb-4 flex items-center gap-2">
                                            {esPq ? '🎯 Pre-Qualy' : `🏁 ${t('campeonato.proxima.carrera')}`}
                                        </h3>
                                        <div className="space-y-3">
                                            <div>
                                                <div className="text-white/80 text-sm mb-1">
                                                    {esPq ? t('campeonato.proxima.clasificatoriaPrevia') : t('campeonato.ronda', { n: pista.round })}
                                                </div>
                                                <div className="flex items-center gap-3">
                                                    {!esPq && <TrackLogo name={pista.name} size="md" />}
                                                    <div className="text-white font-bold text-xl">{nextEvent.name}</div>
                                                </div>
                                            </div>
                                            <div className="text-white/90 text-sm">
                                                📅 {formatDateFull(nextEvent.date, locale)}
                                            </div>
                                            <div className="text-white/90 text-sm">
                                                🕐 {esPq ? formatTimeWindow(ventana, lang) : `${hora}h`} <span className="opacity-70">({t('campeonato.espana')})</span>
                                                {local && <span className="opacity-70"> · {t('campeonato.tuHora', { hora: local })}</span>}
                                            </div>
                                            {!esPq && pista.country && (
                                                <div className="text-white/90 text-sm">
                                                    📍 {pista.country}
                                                </div>
                                            )}
                                            {esPq && (
                                                <p className="text-white/80 text-xs">
                                                    {t('campeonato.proxima.prequalyTexto')}
                                                </p>
                                            )}
                                            {!esPq && pista.layoutImage && (
                                                <div className="relative w-full h-32 bg-black/30 rounded-lg overflow-hidden mt-4">
                                                    <Image
                                                        src={pista.layoutImage}
                                                        alt={pista.name}
                                                        fill
                                                        className="object-contain p-2"
                                                    />
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                );
                            })()}

                            {/* Nueva edición: los veteranos confirman aquí si continúan */}
                            {championship.edition && (championship.registrations || []).some(r => r.carryover) && (() => {
                                const veteranos = championship.registrations.filter(r => r.carryover);
                                const confirmados = veteranos.filter(r => estadoContinuidad(r, continuations) === CONTINUIDAD.CONFIRMADA).length;
                                const plazo = championship.edition.continuityDeadline;
                                const cerrado = Boolean(championship.edition.continuityClosedFor) || (plazo && hoyEnEspana() > plazo);
                                return (
                                    <div className="bg-gradient-to-br from-emerald-900/50 to-teal-900/40 border border-emerald-400/40 rounded-lg p-4">
                                        <h3 className="text-white font-bold mb-1">🔁 {t('campeonato.continuidad.titulo')}</h3>
                                        <p className="text-gray-200 text-sm mb-3">
                                            {cerrado
                                                ? t('campeonato.continuidad.cerrado')
                                                : <>{t('campeonato.continuidad.texto', { edicion: championship.edition.previousName || t('campeonato.continuidad.edicionAnterior') })}{plazo ? <> {t('campeonato.antesDel')} <strong>{new Date(`${plazo}T12:00:00`).toLocaleDateString(locale)}</strong></> : ''}.</>}
                                        </p>
                                        <button
                                            onClick={() => setShowContinuity(true)}
                                            className={`w-full px-3 py-2 text-sm rounded-lg font-semibold transition-colors ${cerrado ? 'bg-gray-600 hover:bg-gray-700 text-gray-200' : 'bg-emerald-600 hover:bg-emerald-700 text-white'}`}
                                        >
                                            {cerrado ? t('campeonato.continuidad.verConfirmaciones') : t('campeonato.continuidad.confirmar')}
                                        </button>
                                        <p className="text-gray-400 text-xs mt-2 text-center">{t('campeonato.continuidad.yaConfirmaron', { a: confirmados, total: veteranos.length })}</p>
                                    </div>
                                );
                            })()}

                            {/* Declaración de autos — la sección completa vive en la
                                pestaña Información, a media página: sin este acceso en
                                la barra lateral (siempre visible) los pilotos no la
                                encontraban. */}
                            {championship.carUsageTracking?.enabled
                                && championship.carUsageTracking.mode !== 'fixed'
                                && (() => {
                                    const cat = championship.carUsageTracking;
                                    const elegibles = flatRegs.filter(r =>
                                        inscripcionCuenta(r, championship)
                                    );
                                    if (elegibles.length === 0) return null;
                                    const declarados = elegibles.filter(r => (r.declaredCars || []).length > 0).length;
                                    const limite = cat.declarationDeadline
                                        ? new Date(cat.declarationDeadline + 'T23:59:59')
                                        : null;
                                    const vencido = Boolean(limite) && hoyEnEspana() > cat.declarationDeadline;
                                    return (
                                        <div className="bg-white/10 backdrop-blur-sm border border-white/30 rounded-lg p-4">
                                            <h3 className="text-white font-bold mb-2">🚗 {t('campeonato.autos.tusAutosTitulo')}</h3>
                                            <p className="text-gray-300 text-sm mb-3">
                                                {vencido
                                                    ? t('campeonato.autos.plazoTerminado')
                                                    : `${t('campeonato.autos.declaraLos', { n: cat.maxCarsPerDriver ?? 3 })}${limite ? ` ${t('campeonato.antesDel')} ${limite.toLocaleDateString(locale)}` : ''}.`}
                                            </p>
                                            <button
                                                onClick={() => setShowCarDeclaration(true)}
                                                className={`w-full px-4 py-2 rounded-lg font-semibold text-sm transition-all ${vencido
                                                    ? 'bg-white/10 hover:bg-white/20 text-white'
                                                    : 'bg-gradient-to-r from-orange-600 to-red-600 hover:from-orange-700 hover:to-red-700 text-white'}`}
                                            >
                                                {vencido ? t('campeonato.autos.verDeclaraciones') : t('campeonato.autos.declarar')}
                                            </button>
                                            <p className="text-gray-400 text-xs mt-2 text-center">
                                                {t('campeonato.autos.pilotosYaDeclararon', { a: declarados, total: elegibles.length })}
                                            </p>
                                        </div>
                                    );
                                })()}

                            {/* Progreso rápido */}
                            <div className="bg-white/10 backdrop-blur-sm border border-white/30 rounded-lg p-4">
                                <h3 className="text-white font-bold mb-3">📊 {t('campeonato.progreso')}</h3>
                                <div className="text-center">
                                    <div className="text-4xl font-bold text-orange-400 mb-2">
                                        {progress.percentage}%
                                    </div>
                                    <div className="text-gray-300 text-sm">
                                        {t('campeonato.progresoDe', { a: progress.completed, total: progress.total })}
                                    </div>
                                    <div className="w-full bg-gray-700 rounded-full h-2 mt-3">
                                        <div
                                            className="bg-gradient-to-r from-green-500 to-emerald-500 h-full rounded-full transition-all"
                                            style={{ width: `${progress.percentage}%` }}
                                        />
                                    </div>
                                </div>
                            </div>

                            {/* Inscripción */}
                            {championship.registration?.enabled && registro.abierta && (
                                <div className="bg-gradient-to-br from-green-600/20 to-emerald-600/20 border border-green-400/30 rounded-xl p-6">
                                    <h3 className="text-white font-bold text-lg mb-2 flex items-center gap-2">
                                        📝 {t('campeonato.inscripcion.titulo')}
                                    </h3>
                                    <p className="text-gray-300 text-sm mb-4">
                                        {t('campeonato.inscripcion.abiertas')}
                                    </p>
                                    {championship.registration?.maxParticipants > 0 && (
                                        <div className="text-sm text-gray-300 mb-3">
                                            👥 {t('campeonato.inscripcion.cupos', { a: (championship.registrations || []).filter(r => r.status === 'approved').length, total: championship.registration.maxParticipants })}
                                        </div>
                                    )}
                                    {championship.registration?.deadline && (
                                        <div className="text-sm text-orange-300 mb-3">
                                            📅 {t('campeonato.inscripcion.hasta', { fecha: new Date(championship.registration.deadline).toLocaleDateString(locale) })}
                                        </div>
                                    )}
                                    <div className="text-sm text-gray-300 mb-2">
                                        🧾 {t('campeonato.inscripcion.aprobacion')}: {championship.registration?.requiresApproval ? t('campeonato.inscripcion.manual') : t('campeonato.inscripcion.automatica')}
                                    </div>
                                    <div className="text-sm text-gray-300 mb-2">
                                        ✅ {t('campeonato.inscripcion.aceptarReglamento')}: {championship.registration?.acceptRules ? t('campeonato.si') : t('campeonato.no')}
                                    </div>
                                    {championship.registration?.fields?.length > 0 && (
                                        <div className="text-sm text-gray-300 mb-3">
                                            📌 {t('campeonato.inscripcion.campos')}: {championship.registration.fields.join(', ')}
                                        </div>
                                    )}
                                    <button
                                        onClick={() => setShowRegistration(true)}
                                        className="w-full bg-gradient-to-r from-green-600 to-emerald-600 hover:from-green-700 hover:to-emerald-700 text-white px-4 py-3 rounded-lg font-bold transition-all text-center"
                                    >
                                        🏁 {t('campeonato.inscripcion.inscribirme')}
                                    </button>
                                    <AvisoComunidad orgId={championship.orgId} className="mt-3" />
                                </div>
                            )}

                            {/* Inscripción cerrada: se dice por qué, en vez de
                                hacer desaparecer el bloque sin explicación. */}
                            {championship.registration?.enabled && !registro.abierta && (
                                <div className="bg-white/5 border border-white/10 rounded-xl p-4">
                                    <div className="flex items-center gap-2 text-gray-300 font-semibold">
                                        <span>🔒</span>
                                        <span>{t(`campeonato.inscripcion.cerrada.${registro.motivo}`)}</span>
                                    </div>
                                    {registro.motivo === 'plazo' && championship.registration?.deadline && (
                                        <p className="text-sm text-gray-400 mt-2">
                                            {t('campeonato.inscripcion.plazoTermino', { fecha: new Date(championship.registration.deadline + 'T00:00:00').toLocaleDateString(locale) })}
                                        </p>
                                    )}
                                    {registro.motivo === 'completo' && (
                                        <p className="text-sm text-gray-400 mt-2">
                                            {t('campeonato.inscripcion.plazasCubiertas', { n: registro.cupos })}
                                        </p>
                                    )}
                                    {registro.motivo === 'finalizado' && (
                                        <p className="text-sm text-gray-400 mt-2">
                                            {t('campeonato.inscripcion.todasDisputadas')}
                                        </p>
                                    )}
                                </div>
                            )}

                            {/* Ya inscritos (o campeonato en curso): avisos y dudas por WhatsApp.
                                Mientras está abierta, el aviso va en la tarjeta «Inscríbete». */}
                            {!(championship.registration?.enabled && registro.abierta) && championship.status !== 'completed' && (
                                <AvisoComunidad orgId={championship.orgId} />
                            )}

                            {/* Transmisión: todos los casters, con las salas que narra cada uno */}
                            {hasStreaming && (
                                <div className="bg-white/10 backdrop-blur-sm border border-white/30 rounded-lg p-4">
                                    <h3 className="text-white font-bold mb-3">
                                        📺 {transmisiones.length > 1 ? t('campeonato.transmisiones', { n: transmisiones.length }) : t('campeonato.transmision')}
                                    </h3>
                                    <div className="space-y-3">
                                        {transmisiones.map(tm => (
                                            <div key={tm.url} className="bg-black/20 border border-white/10 rounded-lg p-3">
                                                <div className="flex items-center justify-between gap-2">
                                                    <div className="min-w-0">
                                                        <div className="text-gray-400 text-xs">🎙️ Caster</div>
                                                        <div className="text-white font-bold truncate">{tm.caster}</div>
                                                    </div>
                                                    <a
                                                        href={tm.url}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="flex-shrink-0 px-3 py-1.5 bg-white/10 hover:bg-white/20 border border-white/30 text-white rounded-lg text-xs font-semibold transition-all"
                                                    >
                                                        {tm.plataforma?.icon || '📺'} {t('campeonato.verEn', { plataforma: tm.plataforma?.label || 'Stream' })}
                                                    </a>
                                                </div>
                                                {tm.salas.length > 0 && (
                                                    <div className="flex flex-wrap gap-1.5 mt-2">
                                                        {tm.salas.map(sala => (
                                                            <span
                                                                key={sala.name}
                                                                className="text-xs px-2 py-0.5 rounded-full border"
                                                                style={{ color: sala.color, borderColor: `${sala.color}66`, backgroundColor: `${sala.color}1a` }}
                                                            >
                                                                {sala.name}{sala.hour ? ` · ${sala.hour}h` : ''}{horaSalaLocal(sala.hour) ? ` (${t('campeonato.tuHora', { hora: horaSalaLocal(sala.hour) })})` : ''}
                                                            </span>
                                                        ))}
                                                    </div>
                                                )}
                                                {tm.hosts.length > 0 && (
                                                    <div className="text-gray-400 text-xs mt-2">
                                                        🏠 Host: <span className="text-gray-200">{tm.hosts.join(', ')}</span>
                                                    </div>
                                                )}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            {/* Botón volver */}
                            <button
                                onClick={() => router.push('/')}
                                className="w-full bg-white/10 hover:bg-white/20 border border-white/30 text-white px-4 py-3 rounded-lg font-semibold transition-all"
                            >
                                ← {t('campeonato.volverInicio')}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* Modal de Inscripción */}
            {showRegistration && (
                <RegistrationForm
                    championship={championship}
                    onClose={() => setShowRegistration(false)}
                    onSuccess={() => loadChampionshipData()}
                />
            )}

            {/* Modal de Declaración de Autos */}
            {showCarDeclaration && championship?.carUsageTracking?.enabled && (() => {
                // Inscritos que pueden declarar (aprobados, o todos si el
                // campeonato es de auto-aprobación).
                const eligible = flatRegs.filter(r =>
                    inscripcionCuenta(r, championship)
                );
                // Si el visitante tiene sesión y coincide con un inscrito, se
                // le abre ya su propia declaración; si no (el caso normal: los
                // pilotos se inscriben sin cuenta), se identifica eligiéndose
                // de la lista dentro del modal.
                const myReg = currentUser
                    ? eligible.find(r =>
                        r.gt7Id === currentUser.displayName || r.psnId === currentUser.displayName || r.email === currentUser.email
                    )
                    : null;
                return (
                    <CarDeclarationModal
                        championship={championship}
                        registration={myReg}
                        registrations={eligible}
                        onClose={() => setShowCarDeclaration(false)}
                        onSuccess={() => { loadChampionshipData(); setShowCarDeclaration(false); }}
                    />
                );
            })()}

            {showContinuity && championship?.edition && (
                <ContinuityModal
                    championship={championship}
                    divisions={divisions}
                    continuations={continuations}
                    onClose={() => setShowContinuity(false)}
                    onSaved={() => FirebaseService.getContinuations(championshipId).then(setContinuations).catch(() => {})}
                />
            )}

            {/* Modal de Reclamación */}
            {showClaimForm && (
                <ClaimForm
                    championshipId={championshipId}
                    championship={championship}
                    teams={teams}
                    tracks={tracks}
                    divisions={divisions}
                    onClose={() => setShowClaimForm(false)}
                    onSubmitted={() => loadChampionshipData()}
                />
            )}

            {/* Modal de Descargo del acusado sobre una reclamación en estudio */}
            {defenseFormClaim && (
                <DefenseForm
                    championshipId={championshipId}
                    championship={championship}
                    claim={defenseFormClaim}
                    defenses={defenses}
                    onClose={() => setDefenseFormClaim(null)}
                    onSubmitted={() => loadChampionshipData()}
                />
            )}

            {/* Modal de Alegación (apelación) sobre una reclamación resuelta */}
            {appealFormClaim && (
                <AppealForm
                    championshipId={championshipId}
                    championship={championship}
                    claim={appealFormClaim}
                    existingAppeals={appeals}
                    appealWindowHours={championship.penaltiesConfig?.appealWindowHours || 48}
                    onClose={() => setAppealFormClaim(null)}
                    onSubmitted={() => loadChampionshipData()}
                />
            )}

            {/* Modal Detalles de Circuito */}
            {selectedTrack && (
                <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm" onClick={() => setSelectedTrack(null)}>
                    <div
                        className="bg-gradient-to-br from-slate-800 to-slate-900 rounded-2xl border border-white/10 w-full max-w-5xl max-h-[90vh] overflow-y-auto shadow-2xl"
                        onClick={e => e.stopPropagation()}
                    >
                        {/* Header del modal */}
                        <div className="flex items-center justify-between p-6 border-b border-white/10">
                            <div>
                                <div className="flex items-center gap-3 mb-1">
                                    <span className="text-2xl font-bold text-orange-400">R{selectedTrack.round}</span>
                                    <TrackLogo name={selectedTrack.name} size="md" />
                                    <h2 className="text-2xl font-bold text-white">{selectedTrack.name}</h2>
                                </div>
                                <div className="flex items-center gap-3 text-gray-400 text-sm flex-wrap">
                                    {selectedTrack.date && <span>📅 {formatDateFull(selectedTrack.date, locale)}</span>}
                                    <span>🕐 {getRaceTime(championship, selectedTrack)}h ({t('campeonato.espana')}){localRaceTime(selectedTrack.date, getRaceTime(championship, selectedTrack)) && ` · ${t('campeonato.tuHora', { hora: localRaceTime(selectedTrack.date, getRaceTime(championship, selectedTrack)) })}`}</span>
                                    {selectedTrack.country && <span>📍 {selectedTrack.country}</span>}
                                    {/* Estado calculado de los datos, como en el calendario:
                                        track.status casi nunca se actualiza. */}
                                    {estadoCarrera(selectedTrack) === 'completada' && <span className="bg-green-500/20 text-green-300 text-xs px-2 py-0.5 rounded-full">{t('campeonato.estado.completada')}</span>}
                                    {estadoCarrera(selectedTrack) === 'en-curso' && <span className="bg-yellow-500/20 text-yellow-300 text-xs px-2 py-0.5 rounded-full">{t('campeonato.estado.enCurso')}</span>}
                                    {estadoCarrera(selectedTrack) === 'pendiente' && <span className="bg-red-500/20 text-red-300 text-xs px-2 py-0.5 rounded-full">{t('campeonato.estado.pendiente')}</span>}
                                </div>
                            </div>
                            <button
                                onClick={() => setSelectedTrack(null)}
                                className="text-gray-400 hover:text-white transition-colors p-2 rounded-lg hover:bg-white/10"
                            >
                                ✕
                            </button>
                        </div>

                        <div className="p-6 space-y-6">
                            {vistaCarrera === 'sala' && (<>
                            {/* Layout del circuito */}
                            {selectedTrack.layoutImage && (
                                <div className="relative w-full h-56 bg-black/30 rounded-xl overflow-hidden">
                                    <Image src={selectedTrack.layoutImage} alt={selectedTrack.name} fill className="object-contain p-3" />
                                </div>
                            )}

                            {/* Autos específicos */}
                            {selectedTrack.specificCars && (
                                <div className="bg-orange-500/10 border border-orange-500/30 rounded-xl p-4">
                                    <h3 className="text-orange-200 font-bold mb-2">🚗 {t('campeonato.autosObligatorios')}</h3>
                                    <p className="text-orange-100 text-sm">
                                        {(selectedTrack.allowedCars && selectedTrack.allowedCars.length > 0)
                                            ? selectedTrack.allowedCars.join(', ')
                                            : t('campeonato.listaPendiente')}
                                    </p>
                                </div>
                            )}

                            {/* Configuración de sala, en el orden y con los nombres del juego */}
                            <div>
                                <h3 className="text-white font-bold mb-3">🎮 {t('campeonato.configuracionSala')}</h3>
                                <RoomConfigView track={selectedTrack} />
                            </div>

                            {/* Notas */}
                            {selectedTrack.rules?.notes && (
                                <div className="bg-blue-500/10 border border-blue-500/20 rounded-xl p-4">
                                    <h3 className="text-blue-200 font-bold mb-2">📝 {t('campeonato.notas')}</h3>
                                    <p className="text-blue-100 text-sm whitespace-pre-line">{selectedTrack.rules.notes}</p>
                                </div>
                            )}

                            </>)}

                            {/* Resultados del circuito */}
                            {vistaCarrera === 'resultados' && (() => {
                                // Resultado con las sanciones de posiciones y descalificación ya aplicadas
                                const trackVista = aplicarSancionesDeCarrera([selectedTrack], penalties, championship)[0];
                                const hasDivResults = championship?.divisionsConfig?.enabled && divisions.length > 0 && trackVista.results?.divisions;
                                const hasNonDivResults = !championship?.divisionsConfig?.enabled && trackVista.results?.racePositions && Object.keys(trackVista.results.racePositions).length > 0;
                                const hasFallbackPoints = trackVista.points && Object.keys(trackVista.points).length > 0;
                                if (!hasDivResults && !hasNonDivResults && !hasFallbackPoints) return null;
                                return (
                                    <div className="bg-white/5 rounded-xl p-4">
                                        <h3 className="text-white font-bold mb-3">📊 {t('campeonato.resultados')}</h3>
                                        {hasDivResults ? (
                                            <div className="space-y-4">
                                                {divisions
                                                    .slice()
                                                    .sort((a, b) => (a.order || 0) - (b.order || 0))
                                                    .map(div => {
                                                        const divResult = trackVista.results.divisions[div.id];
                                                        if (!divResult?.racePositions || Object.keys(divResult.racePositions).length === 0) return null;
                                                        const divColor = div.color || '#f97316';
                                                        const entries = ordenarPosiciones(Object.entries(divResult.racePositions));
                                                        const extras = extrasDeCarrera(divResult, canonPiloto);
                                                        const suplentes = suplentesDeBloque(divResult, championship);
                                                        return (
                                                            <div key={div.id}>
                                                                <div
                                                                    className="flex items-center gap-2 mb-2 px-3 py-1.5 rounded-lg text-xs font-bold"
                                                                    style={{ background: `${divColor}20`, border: `1px solid ${divColor}30`, color: divColor }}
                                                                >
                                                                    <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ backgroundColor: divColor }} />
                                                                    {div.name}
                                                                </div>
                                                                <ExtrasCarrera extras={extras} nombreVisible={nombreVisible} />
                                                                <NotaSancionesCarrera cambios={divResult.sancionesAplicadas} nombreVisible={nombreVisible} />
                                                                <div className="space-y-1">
                                                                    {entries.map(([driverName, position], idx) => {
                                                                        const pts = divResult.racePoints?.[driverName];
                                                                        const extra = extras.porPiloto[canonPiloto(driverName)];
                                                                        const sumados = (extra?.qualyPts || 0) + (extra?.flPts || 0);
                                                                        const abandono = esAbandono(position);
                                                                        const medal = abandono ? null : getPositionMedal(idx);
                                                                        const colors = abandono ? { bg: 'bg-red-900/10', text: 'text-red-300' } : getResultColors(idx);
                                                                        return (
                                                                            <div key={driverName} className={`flex items-center gap-2 text-sm px-3 py-2 rounded-lg ${colors.bg}`}>
                                                                                <span className="text-gray-400 w-6 text-right font-mono text-xs flex-shrink-0">{abandono ? <span className="text-red-400 font-bold">{String(position).toUpperCase()}</span> : `${position}°`}</span>
                                                                                <span className="text-gray-300 flex-1 min-w-0 flex items-center">
                                                                                    <span className="truncate">{medal && <span className="mr-1">{medal}</span>}{nombreVisible(driverName)}</span>
                                                                                    <ExtrasPiloto extra={extra} />
                                                                                </span>
                                                                                {suplentes[driverName] && <span className="text-[11px] text-purple-300 flex-shrink-0">{t('campeonato.suplente', { nombre: nombreVisible(suplentes[driverName]) })}</span>}
                                                                                {pts != null && (
                                                                                    <span className={`font-bold text-xs flex-shrink-0 ${colors.text}`}>
                                                                                        {sumados > 0 && <span className="text-gray-500 font-normal mr-1">{pts}+{sumados}=</span>}
                                                                                        {pts + sumados} pts
                                                                                    </span>
                                                                                )}
                                                                            </div>
                                                                        );
                                                                    })}
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                            </div>
                                        ) : hasNonDivResults ? (() => {
                                            const extras = extrasDeCarrera(trackVista.results, canonPiloto);
                                            const suplentes = suplentesDeBloque(trackVista.results, championship);
                                            return (
                                            <div className="space-y-1">
                                                <ExtrasCarrera extras={extras} nombreVisible={nombreVisible} />
                                                <NotaSancionesCarrera cambios={trackVista.results.sancionesAplicadas} nombreVisible={nombreVisible} />
                                                {ordenarPosiciones(Object.entries(trackVista.results.racePositions))
                                                    .map(([driverName, position], idx) => {
                                                        const pts = trackVista.results.racePoints?.[driverName];
                                                        const extra = extras.porPiloto[canonPiloto(driverName)];
                                                        const sumados = (extra?.qualyPts || 0) + (extra?.flPts || 0);
                                                        const abandono = esAbandono(position);
                                                        const medal = abandono ? null : getPositionMedal(idx);
                                                        const colors = abandono ? { bg: 'bg-red-900/10', text: 'text-red-300' } : getResultColors(idx);
                                                        return (
                                                            <div key={driverName} className={`flex items-center gap-2 text-sm px-3 py-2 rounded-lg ${colors.bg}`}>
                                                                <span className="text-gray-400 w-6 text-right font-mono text-xs flex-shrink-0">{abandono ? <span className="text-red-400 font-bold">{String(position).toUpperCase()}</span> : `${position}°`}</span>
                                                                <span className="text-gray-300 flex-1 min-w-0 flex items-center">
                                                                    <span className="truncate">{medal && <span className="mr-1">{medal}</span>}{nombreVisible(driverName)}</span>
                                                                    <ExtrasPiloto extra={extra} />
                                                                </span>
                                                                {suplentes[driverName] && <span className="text-[11px] text-purple-300 flex-shrink-0">{t('campeonato.suplente', { nombre: nombreVisible(suplentes[driverName]) })}</span>}
                                                                {pts != null && (
                                                                    <span className={`font-bold text-xs flex-shrink-0 ${colors.text}`}>
                                                                        {sumados > 0 && <span className="text-gray-500 font-normal mr-1">{pts}+{sumados}=</span>}
                                                                        {pts + sumados} pts
                                                                    </span>
                                                                )}
                                                            </div>
                                                        );
                                                    })}
                                            </div>
                                            );
                                        })()
                                            : (
                                            /* Fallback para circuitos sin datos de posiciones (guardados antes de la actualización) */
                                            <div className="grid grid-cols-2 gap-2">
                                                {Object.entries(trackVista.points)
                                                    .sort(([, a], [, b]) => b - a)
                                                    .map(([driverName, pts], idx) => {
                                                        const colors = getResultColors(idx);
                                                        const medal = getPositionMedal(idx);
                                                        return (
                                                            <div key={driverName} className={`flex justify-between items-center text-sm px-3 py-2 rounded-lg ${colors.bg}`}>
                                                                <span className="text-gray-300 truncate">{medal && <span className="mr-1">{medal}</span>}{nombreVisible(driverName)}</span>
                                                                <span className={`font-bold ml-2 ${colors.text}`}>{pts}</span>
                                                            </div>
                                                        );
                                                    })}
                                            </div>
                                        )}
                                    </div>
                                );
                            })()}
                        </div>

                        <div className="px-6 pb-6">
                            <button
                                onClick={() => setSelectedTrack(null)}
                                className="w-full bg-white/10 hover:bg-white/20 border border-white/20 text-white px-4 py-3 rounded-lg font-semibold transition-all"
                            >
                                {t('campeonato.cerrar')}
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}


/** «⚖️ Resultado corregido por sanciones»: quién bajó puestos o fue descalificado. */
function NotaSancionesCarrera({ cambios, nombreVisible }) {
    const { t } = useI18n();
    if (!cambios || cambios.length === 0) return null;
    return (
        <div className="mb-2 px-3 py-2 rounded-lg bg-red-900/20 border border-red-500/30 text-xs text-red-100 space-y-0.5">
            <p className="font-semibold">⚖️ {t('campeonato.corregidoSanciones')}</p>
            {cambios.map((c, i) => (
                <p key={i}>
                    {nombreVisible(c.piloto)}: {c.tipo === 'disqualification'
                        ? <>{t('campeonato.descalificado')}{c.de ? ` (${t('campeonato.llego', { pos: c.de })})` : ''}</>
                        : <>{t('campeonato.pierdePosiciones', { n: c.puestos, de: c.de, a: c.a })}</>}
                    <span className="text-red-300/70"> · {c.sancion}</span>
                </p>
            ))}
        </div>
    );
}


const dominio = (url) => { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } };

/** Enlaces a los vídeos de una reclamación o descargo. */
function EnlacesVideo({ urls }) {
    const lista = (Array.isArray(urls) ? urls : (urls ? [urls] : [])).filter(u => /^https?:\/\//.test(u));
    if (lista.length === 0) return null;
    return (
        <div className="flex flex-wrap gap-2 mt-2">
            {lista.map((url, i) => (
                <a key={url} href={url} target="_blank" rel="noopener noreferrer"
                    className="text-xs px-2 py-1 rounded bg-blue-500/15 border border-blue-400/30 text-blue-200 hover:bg-blue-500/25">
                    🎥 {lista.length > 1 ? `${i + 1}` : ''}{' '}{dominio(url)}
                </a>
            ))}
        </div>
    );
}

/** Descargos de los acusados (6.6.3), publicados junto a la reclamación. */
function ListaDescargos({ descargos, t, nombreVisible }) {
    if (!descargos?.length) return null;
    return (
        <div className="mt-3 pl-3 border-l-2 border-sky-500/40 space-y-2">
            {descargos.map(d => (
                <div key={d.id} className="text-xs">
                    <div className="text-sky-300 font-semibold">🛡️ {t('campeonato.reclamacion.descargoDe', { nombre: nombreVisible(d.accusedName) })}</div>
                    <div className="text-gray-300 whitespace-pre-line">{d.text}</div>
                    <EnlacesVideo urls={d.evidence} />
                </div>
            ))}
        </div>
    );
}

/** Copia al portapapeles la lista de la Pre-Qualy con formato de WhatsApp. */
function BotonCopiarPreQualy({ texto, className = '' }) {
    const { t } = useI18n();
    const [estado, setEstado] = useState('');
    const copiar = async () => {
        try {
            await navigator.clipboard.writeText(texto());
            setEstado('ok');
        } catch {
            setEstado('error');
        }
        setTimeout(() => setEstado(''), 2500);
    };
    return (
        <button type="button" onClick={copiar}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-green-600 hover:bg-green-700 text-white transition-all ${className}`}>
            {estado === 'ok' ? `✅ ${t('campeonato.prequaly.copiado')}`
                : estado === 'error' ? `⚠️ ${t('campeonato.prequaly.errCopiar')}`
                    : `📋 ${t('campeonato.prequaly.copiar')}`}
        </button>
    );
}
