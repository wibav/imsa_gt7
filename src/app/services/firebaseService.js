import {
  getFirestore,
  collection,
  getDocs,
  getDoc,
  getDocFromServer,
  setDoc,
  doc,
  deleteDoc,
  query,
  where,
  orderBy,
  addDoc,
  updateDoc,
  arrayUnion,
  increment,
  writeBatch,
  deleteField,
  runTransaction,
  serverTimestamp
} from "firebase/firestore";
import { normalizarResultadosPreQualy } from '../utils/preQualy';
import {
  getStorage,
  ref,
  uploadBytes,
  getDownloadURL,
  deleteObject
} from "firebase/storage";
import { app, auth } from "../api/firebase/firebaseConfig";
import { declarationDocId } from "../utils/carUsageCalculator";
import { idDescargo } from "../utils/descargo";
import { planificarDescarte } from "../utils/pilotIdentityMatcher";
import { claveNombre } from "../utils/nombresPiloto";
import { normalizarRedes } from "../utils/casterLinks";
import { conflictosDeMiembros } from "../utils/teamTagMatcher";
// Fuente única de límites por plan, compartida con functions/main.py (que
// la importa desde el mismo archivo) — antes vivían duplicados a mano aquí
// y en Python, con solo un comentario pidiendo mantenerlos en sync.
import PLAN_LIMITS_JSON from "../../../functions/planLimits.json";
import { Championship, Team, Track, Event } from "../models/Championship";
import { Penalty, Claim, Appeal } from "../models/Penalty";
import { sortSubcollectionDocs } from "../utils/subcollectionOrder";

const db = getFirestore(app);
const storage = getStorage(app);

// Fase 3 (routing por organización, ver ADR-002/SPEC-3): FirebaseService es
// una clase estática, no un componente React, así que no puede leer
// OrganizationContext directamente. OrganizationProvider llama a
// FirebaseService.setCurrentOrgId(orgId) apenas resuelve el tenant desde la
// URL, y todas las queries de abajo leen esta variable de módulo. Por
// defecto es 'gt7-esp' (comportamiento idéntico al de antes de Fase 3, para
// cualquier ruta que no use el prefijo /l/{slug}).
let currentOrgId = 'gt7-esp';

/**
 * Copia sin los campos `undefined` (a cualquier profundidad), que Firestore no
 * admite. Solo recorre objetos planos y arrays: Timestamp, FieldValue, Date…
 * se dejan tal cual.
 */
function sinUndefined(valor) {
  if (Array.isArray(valor)) return valor.map(sinUndefined);
  if (valor && typeof valor === 'object' && Object.getPrototypeOf(valor) === Object.prototype) {
    return Object.fromEntries(Object.entries(valor).filter(([, v]) => v !== undefined).map(([k, v]) => [k, sinUndefined(v)]));
  }
  return valor;
}

export class FirebaseService {
  static setCurrentOrgId(orgId) {
    currentOrgId = orgId;
  }

  static getCurrentOrgId() {
    return currentOrgId;
  }

  // Obtener todos los equipos (catálogo de la organización activa)
  static async getTeams() {
    try {
      const q = query(collection(db, "teams"), where("orgId", "==", currentOrgId));
      const teamSnapshot = await getDocs(q);
      const teams = teamSnapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      return teams;
    } catch (error) {
      console.error("Error fetching teams: ", error);
      throw error;
    }
  }

  // Guardar equipos (estampa siempre orgId, sin depender de que el estado
  // de la UI lo preserve — saveTeams hace un reemplazo completo del doc)
  static async saveTeams(teams) {
    try {
      const promises = teams.map(team =>
        setDoc(doc(collection(db, "teams"), String(team.id)), { ...team, orgId: currentOrgId })
      );
      await Promise.all(promises);
      return { success: true };
    } catch (error) {
      console.error("Error saving teams: ", error);
      throw error;
    }
  }

  // Obtener todas las pistas (orden alfabético — Firestore las devuelve en
  // orden de id, no de nombre, y todos los selectores del catálogo cuelgan
  // de este método)
  static async getTracks() {
    try {
      const tracksCol = collection(db, "tracks");
      const trackSnapshot = await getDocs(tracksCol);
      const tracks = trackSnapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      }));
      tracks.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
      return tracks;
    } catch (error) {
      console.error("Error fetching tracks: ", error);
      throw error;
    }
  }

  // Catálogo global de coches de GT7 (574, con carClass/PR/potencia/peso),
  // sincronizado por scripts/sync-official-cars-catalog.js. Orden alfabético
  // por el mismo motivo que getTracks().
  //
  // Cacheado en memoria durante la sesión: son 574 documentos que solo
  // cambian cuando se re-sincroniza el catálogo (tras una actualización del
  // juego), y se piden en cada apertura del modal de declaración y del
  // formulario de campeonato. Se guarda la promesa, no el resultado, para
  // que varias llamadas simultáneas compartan una sola lectura.
  static _carsPromise = null;

  static async getCars() {
    if (!FirebaseService._carsPromise) {
      FirebaseService._carsPromise = (async () => {
        const snapshot = await getDocs(collection(db, "cars"));
        const cars = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        cars.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
        return cars;
      })().catch(error => {
        // No cachear el fallo: el siguiente intento debe poder reintentar.
        FirebaseService._carsPromise = null;
        console.error("Error fetching cars: ", error);
        throw error;
      });
    }
    return FirebaseService._carsPromise;
  }

  // Guardar pistas
  /**
   * Borra una pista del catálogo global.
   *
   * Existe porque saveTracks() solo escribe (setDoc por pista): pasarle la
   * lista ya filtrada —como hacía /tracksAdmin— reescribía las 120 pistas
   * supervivientes y dejaba intacta la que se quería eliminar, mientras la UI
   * anunciaba "eliminada correctamente".
   */
  static async deleteTrackFromCatalog(trackId) {
    try {
      await deleteDoc(doc(collection(db, "tracks"), String(trackId)));
      return { success: true };
    } catch (error) {
      console.error("Error deleting track: ", error);
      throw error;
    }
  }

  // ══════════════════════════════════════════
  // Identidades de piloto (fusión de nombres)
  // Ver docs/PLAN_FUSION_PILOTOS.md
  // ══════════════════════════════════════════

  // Cacheada como getCars(): se pide en cada pantalla que muestre nombres de
  // piloto y solo cambia cuando el Administrador de Plataforma fusiona algo.
  // Se guarda la promesa, no el resultado, para que varias llamadas
  // simultáneas compartan una sola lectura.
  static _identitiesPromise = null;

  // Las identidades (~70 documentos) se leían enteras en cada visita a un
  // campeonato. Cambian muy poco: se guardan media hora en el
  // navegador (con más, un cambio de nombre tardaba demasiado en verse).
  static _CLAVE_IDENTIDADES = 'gt7:pilotIdentities:v2';
  static _VIGENCIA_IDENTIDADES_MS = 30 * 60 * 1000;

  static _identidadesGuardadas() {
    try {
      const g = JSON.parse(localStorage.getItem(FirebaseService._CLAVE_IDENTIDADES) || 'null');
      if (g && Array.isArray(g.datos) && Date.now() - g.t < FirebaseService._VIGENCIA_IDENTIDADES_MS) return g.datos;
    } catch { /* sin almacenamiento o dato corrupto: se lee de Firestore */ }
    return null;
  }

  static async getPilotIdentities() {
    if (!FirebaseService._identitiesPromise) {
      FirebaseService._identitiesPromise = (async () => {
        const guardadas = FirebaseService._identidadesGuardadas();
        if (guardadas) return guardadas;
        const snapshot = await getDocs(collection(db, "pilotIdentities"));
        const datos = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
        try {
          localStorage.setItem(FirebaseService._CLAVE_IDENTIDADES, JSON.stringify({ t: Date.now(), datos }));
        } catch { /* modo privado o lleno: solo esta visita */ }
        return datos;
      })().catch(error => {
        FirebaseService._identitiesPromise = null;
        // Un fallo aquí NO debe tumbar la página: sin identidades, los nombres
        // se muestran como siempre se han mostrado.
        console.error("Error fetching pilot identities: ", error);
        return [];
      });
    }
    return FirebaseService._identitiesPromise;
  }

  /**
   * Nombres de piloto ya conocidos, para avisar en la inscripción de que un
   * ID se parece a uno existente.
   *
   * Sale de las inscripciones de todos los campeonatos más las identidades ya
   * fusionadas. No se recorren los participantes de los eventos a propósito:
   * serían 23 lecturas de subcolección para un aviso que es orientativo, y el
   * caso que de verdad parte las estadísticas —volver a inscribirse temporada
   * tras temporada con otro GT7 ID— ya queda cubierto.
   */
  static _knownNamesPromise = null;

  static async getKnownPilotNames() {
    return [...(await FirebaseService._getKnownPilotSources()).keys()];
  }

  /**
   * Nombres conocidos sin contar los que solo aparecen en un campeonato: sirve
   * para revisar sus inscripciones contra el resto de la liga (si se contara
   * el propio campeonato, cada inscrito «ya existiría» y nunca se avisaría).
   */
  static async getKnownPilotNamesExcept(championshipId) {
    const fuentes = await FirebaseService._getKnownPilotSources();
    return [...fuentes.entries()]
      .filter(([, origen]) => [...origen].some(o => o !== championshipId))
      .map(([nombre]) => nombre);
  }

  /** nombre → Set de orígenes (id de campeonato o 'identidad'). Se cachea. */
  static async _getKnownPilotSources() {
    if (!FirebaseService._knownNamesPromise) {
      FirebaseService._knownNamesPromise = (async () => {
        const [champs, identities] = await Promise.all([
          FirebaseService.getChampionships(),
          FirebaseService.getPilotIdentities(),
        ]);
        const nombres = new Map();
        const add = (v, origen) => {
          const n = String(v || '').trim();
          if (!n) return;
          if (!nombres.has(n)) nombres.set(n, new Set());
          nombres.get(n).add(origen);
        };
        champs.forEach(c => {
          (c.registrations || []).forEach(reg => {
            const entradas = Array.isArray(reg.drivers) && reg.drivers.length ? reg.drivers : [reg];
            entradas.forEach(e => [e.gt7Id, e.psnId, e.name].forEach(n => add(n, c.id)));
          });
        });
        identities.forEach(i => { add(i.canonical, 'identidad'); (i.aliases || []).forEach(a => add(a, 'identidad')); });
        return nombres;
      })().catch(error => {
        FirebaseService._knownNamesPromise = null;
        // El aviso es una ayuda, no un requisito: si falla, la inscripción sigue.
        console.error('Error fetching known pilot names: ', error);
        return new Map();
      });
    }
    return FirebaseService._knownNamesPromise;
  }

  static invalidatePilotIdentitiesCache() {
    FirebaseService._knownNamesPromise = null;
    FirebaseService._identitiesPromise = null;
    try { localStorage.removeItem(FirebaseService._CLAVE_IDENTIDADES); } catch { /* sin almacenamiento */ }
  }

  /**
   * Guarda una fusión de identidad.
   *
   * La invariante que sostiene todo el sistema: un alias pertenece como mucho
   * a UNA identidad. Sin ella, dos fusiones podrían contradecirse y el nombre
   * que se acabara mostrando dependería del orden de lectura. Se comparan sin
   * mayúsculas, como al resolver los nombres: «LTR_urzais» y «LTR_uRzAis» en
   * dos identidades distintas dejaron a un piloto fuera de la clasificación.
   *
   * @param {{id?: string, canonical: string, psnId?: string, aliases: string[], note?: string}} identity
   * @param {string} actorEmail - Queda registrado en el documento
   */
  static async savePilotIdentity(identity, actorEmail = '') {
    const canonical = String(identity?.canonical || '').trim();
    if (!canonical) throw new Error('La identidad necesita un nombre canónico');

    const aliases = [...new Set(
      (identity.aliases || []).map(a => String(a || '').trim()).filter(a => a && a !== canonical)
    )];
    if (aliases.length === 0) throw new Error('La identidad necesita al menos un alias además del canónico');

    // Contra lo que hay ahora en Firestore, no contra la copia del navegador
    FirebaseService.invalidatePilotIdentitiesCache();
    const existentes = await FirebaseService.getPilotIdentities();
    const enConflicto = [];
    existentes.forEach(otra => {
      if (otra.id === identity.id) return;
      const suyos = new Set([otra.canonical, ...(otra.aliases || [])].map(claveNombre));
      [canonical, ...aliases].forEach(n => { if (suyos.has(claveNombre(n))) enConflicto.push(`${n} (ya en "${otra.canonical}")`); });
    });
    if (enConflicto.length) {
      throw new Error(`Estos nombres ya pertenecen a otra fusión: ${enConflicto.join(', ')}. Borra esa fusión o edítala para dejarlos en una sola.`);
    }

    const ahora = new Date().toISOString();
    const datos = {
      canonical,
      aliases,
      psnId: String(identity.psnId || '').trim(),
      note: String(identity.note || '').trim(),
      mergedAt: ahora,
      mergedBy: actorEmail,
    };

    if (identity.id) {
      const ref = doc(db, 'pilotIdentities', identity.id);
      const previo = await getDoc(ref);
      const history = [...(previo.data()?.history || []), { at: ahora, by: actorEmail, action: 'merge', aliases }];
      await setDoc(ref, { ...datos, createdAt: previo.data()?.createdAt || ahora, history });
      FirebaseService.invalidatePilotIdentitiesCache();
      return { success: true, id: identity.id };
    }

    const ref = await addDoc(collection(db, 'pilotIdentities'), {
      ...datos,
      createdAt: ahora,
      history: [{ at: ahora, by: actorEmail, action: 'merge', aliases }],
    });
    FirebaseService.invalidatePilotIdentitiesCache();
    return { success: true, id: ref.id };
  }

  // ── Descartes: "estos dos NO son el mismo piloto" ──
  //
  // Sin esto, un grupo que el heurístico propone mal —"Dani" con
  // "gonzalezdanielo"— vuelve a aparecer cada vez que se abre la pantalla, y
  // con 73 grupos propuestos los que nunca se van a fusionar se acumulan como
  // ruido hasta tapar los que sí.
  static _dismissalsPromise = null;

  static async getPilotDismissals() {
    if (!FirebaseService._dismissalsPromise) {
      FirebaseService._dismissalsPromise = (async () => {
        const snapshot = await getDocs(collection(db, 'pilotDismissals'));
        return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      })().catch(error => {
        FirebaseService._dismissalsPromise = null;
        console.error('Error fetching pilot dismissals: ', error);
        return [];
      });
    }
    return FirebaseService._dismissalsPromise;
  }

  /**
   * Marca un conjunto de nombres como personas distintas.
   *
   * Se guardan los nombres del grupo y de ahí se derivan las parejas: guardar
   * el grupo tal cual haría que el descarte dejara de aplicar en cuanto un
   * nombre nuevo se sumara al racimo, y por parejas sigue valiendo.
   */
  static async dismissPilotGroup(names = [], actorEmail = '') {
    const limpios = [...new Set(names.map(n => String(n || '').trim()).filter(Boolean))];
    if (limpios.length < 2) throw new Error('Hacen falta al menos dos nombres para descartarlos');

    // Los descartes que sean subconjunto de este se absorben, y si este ya
    // está contenido en otro no se crea nada.
    //
    // Sin esto, descartar {A,B,C} y más tarde {A,B,C,D} —lo normal cuando un
    // nombre nuevo se suma al racimo— deja dos documentos, y "Recuperar" el
    // primero no devuelve el grupo a las sugerencias porque el segundo sigue
    // cubriendo sus parejas: el botón parecería no hacer nada.
    //
    // Solo se absorben subconjuntos, no cualquier solape. Fusionar {A,B} con
    // {A,C} en {A,B,C} afirmaría que B≠C, que es algo que nadie ha dicho.
    const existentes = await FirebaseService.getPilotDismissals();
    const { cubiertoPor, absorbidos } = planificarDescarte(limpios, existentes);

    if (cubiertoPor) {
      return { success: true, id: cubiertoPor.id, yaCubierto: true };
    }

    const ahora = new Date().toISOString();
    const ref = await addDoc(collection(db, 'pilotDismissals'), {
      names: limpios,
      dismissedAt: ahora,
      dismissedBy: actorEmail,
    });
    for (const d of absorbidos) {
      await deleteDoc(doc(db, 'pilotDismissals', d.id));
    }

    FirebaseService._dismissalsPromise = null;
    return { success: true, id: ref.id, absorbidos: absorbidos.length };
  }

  static async deletePilotDismissal(dismissalId) {
    await deleteDoc(doc(db, 'pilotDismissals', dismissalId));
    FirebaseService._dismissalsPromise = null;
    return { success: true };
  }

  // ── Equipos de la comunidad (racingTeams) ──
  //
  // No confundir con los equipos de un campeonato por equipos
  // (championships/{id}/teams) ni con la colección raíz `teams`, que es del
  // editor de los equipos inventados para el campeonato IMSA GT7 2025. Ver
  // docs/PLAN_EQUIPOS.md.
  static _racingTeamsPromise = null;

  static async getRacingTeams() {
    if (!FirebaseService._racingTeamsPromise) {
      FirebaseService._racingTeamsPromise = (async () => {
        const snapshot = await getDocs(collection(db, 'racingTeams'));
        return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      })().catch(error => {
        FirebaseService._racingTeamsPromise = null;
        // Sin equipos la web se ve como antes: sin avatares junto a los pilotos.
        console.error('Error fetching racing teams: ', error);
        return [];
      });
    }
    return FirebaseService._racingTeamsPromise;
  }

  /**
   * Crea o actualiza un equipo.
   *
   * Invariante: un piloto es miembro actual (sin fecha de salida) de como
   * mucho un equipo. Las siglas del GT7 ID no cuentan para esto: pueden estar
   * desactualizadas, y quien decide el equipo es el administrador.
   */
  static async saveRacingTeam(team, actorEmail = '') {
    const name = String(team?.name || '').trim();
    const tag = String(team?.tag || '').trim().toUpperCase();
    if (!name) throw new Error('El equipo necesita un nombre');
    if (!tag) throw new Error('El equipo necesita unas siglas');

    const limpiarMiembro = (m) => ({
      pilot: String(m.pilot || '').trim(),
      from: m.from || null,
      to: m.to || null,
      source: m.source === 'siglas' ? 'siglas' : 'manual',
    });
    const members = [];
    (team.members || []).map(limpiarMiembro).filter(m => m.pilot).forEach(m => {
      // Un piloto una sola vez: se queda la entrada más reciente
      const i = members.findIndex(x => x.pilot === m.pilot);
      if (i === -1) members.push(m); else members[i] = m;
    });
    const notMembers = [...new Map(
      (team.notMembers || [])
        .map(m => ({ pilot: String(m.pilot || '').trim(), note: String(m.note || '').trim() }))
        .filter(m => m.pilot)
        .map(m => [m.pilot, m])
    ).values()];

    const tagVariants = [...new Set([tag, ...(team.tagVariants || [])
      .map(v => String(v || '').trim()).filter(Boolean)])];

    const existentes = await FirebaseService.getRacingTeams();
    const otroConSiglas = existentes.find(e => e.id !== team.id &&
      [e.tag, ...(e.tagVariants || [])].some(v => String(v).toUpperCase() === tag));
    if (otroConSiglas) throw new Error(`Las siglas ${tag} ya son de ${otroConSiglas.name}`);

    const conflictos = conflictosDeMiembros({ id: team.id, members }, existentes);
    if (conflictos.length) {
      throw new Error(`Estos pilotos ya son miembros de otro equipo: ${conflictos.join(', ')}. Ponles fecha de salida allí primero.`);
    }

    const ahora = new Date().toISOString();
    const datos = {
      name,
      tag,
      tagVariants,
      color: team.color || '#f97316',
      avatarUrl: team.avatarUrl || '',
      bannerUrl: team.bannerUrl || '',
      description: String(team.description || '').trim(),
      members,
      notMembers,
      updatedAt: ahora,
      updatedBy: actorEmail,
    };

    if (team.id) {
      const ref = doc(db, 'racingTeams', team.id);
      const previo = (await getDoc(ref)).data() || {};
      await setDoc(ref, {
        ...datos,
        createdAt: previo.createdAt || ahora,
        history: [...(previo.history || []), { at: ahora, by: actorEmail, action: 'update', members: members.length }],
      });
      FirebaseService._racingTeamsPromise = null;
      return { success: true, id: team.id };
    }

    const ref = await addDoc(collection(db, 'racingTeams'), {
      ...datos,
      createdAt: ahora,
      history: [{ at: ahora, by: actorEmail, action: 'create', members: members.length }],
    });
    FirebaseService._racingTeamsPromise = null;
    return { success: true, id: ref.id };
  }

  /**
   * Borra de Storage una imagen de equipo que ya no usa ningún equipo.
   *
   * Las imágenes se guardan por hash de contenido (uploadImageDeduped), así
   * que dos equipos pueden compartir el mismo archivo: antes de borrar se
   * comprueba contra los documentos recién leídos, no contra la caché.
   *
   * @param {string} url - URL de descarga del avatar o banner
   * @param {string[]} [enUso] - URLs que siguen en uso aunque aún no estén
   *        guardadas (el formulario abierto)
   * @returns {Promise<boolean>} true si se borró
   */
  static async deleteTeamImageIfUnused(url, enUso = []) {
    const path = FirebaseService.storagePathFromUrl(url);
    // Solo lo que está en la carpeta de equipos: una URL externa o una imagen
    // de otra sección no se toca.
    if (!path || !path.startsWith('teams/')) return false;
    const mismoArchivo = (u) => FirebaseService.storagePathFromUrl(u) === path;
    if (enUso.some(mismoArchivo)) return false;

    FirebaseService._racingTeamsPromise = null;
    const equipos = await FirebaseService.getRacingTeams();
    if (equipos.some(e => mismoArchivo(e.avatarUrl) || mismoArchivo(e.bannerUrl))) return false;

    try {
      await FirebaseService.deleteImage(path);
      return true;
    } catch (error) {
      // Que no se pueda limpiar no debe bloquear la edición: quedará como
      // huérfana y la recoge scripts/audit-storage-images.js.
      console.warn('No se pudo borrar la imagen sin uso:', path, error);
      return false;
    }
  }

  static async deleteRacingTeam(teamId) {
    await deleteDoc(doc(db, 'racingTeams', teamId));
    FirebaseService._racingTeamsPromise = null;
    return { success: true };
  }

  // ── Zona Caster (casters) ──
  //
  // Colección global: los casters retransmiten carreras de cualquier
  // organización. Los gestiona el Administrador de Plataforma en /castersAdmin.
  static _castersPromise = null;

  static async getCasters() {
    if (!FirebaseService._castersPromise) {
      FirebaseService._castersPromise = (async () => {
        const snapshot = await getDocs(collection(db, 'casters'));
        return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      })().catch(error => {
        FirebaseService._castersPromise = null;
        console.error('Error fetching casters: ', error);
        return [];
      });
    }
    return FirebaseService._castersPromise;
  }

  /** Crea o actualiza un caster. Las redes se guardan con la URL completa. */
  static async saveCaster(caster, actorEmail = '') {
    const name = String(caster?.name || '').trim();
    if (!name) throw new Error('El caster necesita un nombre');

    const redes = normalizarRedes(caster.redes);
    if (!caster.bannerUrl && redes.length === 0) {
      throw new Error('Añade al menos el banner o una red social');
    }

    const ahora = new Date().toISOString();
    const datos = {
      name,
      bannerUrl: caster.bannerUrl || '',
      redes,
      active: caster.active !== false,
      updatedAt: ahora,
      updatedBy: actorEmail,
    };

    let id = caster.id;
    if (id) {
      const ref = doc(db, 'casters', id);
      const previo = (await getDoc(ref)).data() || {};
      await setDoc(ref, { ...datos, createdAt: previo.createdAt || ahora });
    } else {
      id = (await addDoc(collection(db, 'casters'), { ...datos, createdAt: ahora })).id;
    }
    FirebaseService._castersPromise = null;
    return { success: true, id };
  }

  /**
   * Borra de Storage un banner de caster que ya no usa ningún caster.
   * Mismo criterio que deleteTeamImageIfUnused: solo la carpeta casters/.
   */
  static async deleteCasterImageIfUnused(url, enUso = []) {
    const path = FirebaseService.storagePathFromUrl(url);
    if (!path || !path.startsWith('casters/')) return false;
    const mismoArchivo = (u) => FirebaseService.storagePathFromUrl(u) === path;
    if (enUso.some(mismoArchivo)) return false;

    FirebaseService._castersPromise = null;
    const casters = await FirebaseService.getCasters();
    if (casters.some(c => mismoArchivo(c.bannerUrl))) return false;

    try {
      await FirebaseService.deleteImage(path);
      return true;
    } catch (error) {
      console.warn('No se pudo borrar la imagen sin uso:', path, error);
      return false;
    }
  }

  static async deleteCaster(casterId) {
    await deleteDoc(doc(db, 'casters', casterId));
    FirebaseService._castersPromise = null;
    return { success: true };
  }

  static async getTeamTagDismissals() {
    const snapshot = await getDocs(collection(db, 'teamTagDismissals'));
    return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
  }

  /** "Estas siglas no son un equipo" (MR-Tony es un piloto suelto). */
  static async dismissTeamTag(tag, actorEmail = '') {
    const clave = String(tag || '').trim().toUpperCase();
    if (!clave) throw new Error('Faltan las siglas');
    await setDoc(doc(db, 'teamTagDismissals', clave), {
      tag: clave, dismissedAt: new Date().toISOString(), dismissedBy: actorEmail,
    });
    return { success: true };
  }

  static async deleteTeamTagDismissal(tag) {
    await deleteDoc(doc(db, 'teamTagDismissals', String(tag || '').trim().toUpperCase()));
    return { success: true };
  }

  /**
   * Deshace una fusión. Es un borrado limpio porque la fusión nunca tocó los
   * datos: solo dejaba de existir la equivalencia entre nombres.
   */
  static async deletePilotIdentity(identityId) {
    await deleteDoc(doc(db, 'pilotIdentities', identityId));
    FirebaseService.invalidatePilotIdentitiesCache();
    return { success: true };
  }

  static async saveTracks(tracks) {
    try {
      const promises = tracks.map(track =>
        setDoc(doc(collection(db, "tracks"), String(track.id)), track)
      );
      await Promise.all(promises);
      return { success: true };
    } catch (error) {
      console.error("Error saving tracks: ", error);
      throw error;
    }
  }

  // Obtener un evento por ID - subcollections tienen prioridad, doc principal como fallback
  static async getEvent(eventId) {
    try {
      const eventRef = doc(db, "events", String(eventId));
      const eventSnap = await getDoc(eventRef);

      if (!eventSnap.exists()) {
        return null;
      }

      const baseEventData = { id: eventSnap.id, ...eventSnap.data() };

      // Siempre intentar cargar subcollections (estructura nueva)
      const [participants, waitlist, results, rounds] = await Promise.all([
        this._loadEventParticipants(String(eventId)),
        this._loadEventWaitlist(String(eventId)),
        this._loadEventResults(String(eventId)),
        this._loadEventRounds(String(eventId))
      ]);

      // CA-2.6: cada _loadEvent* devuelve {items, error} en vez de tragar la
      // excepción y devolver [] — un [] indistinguible de "no había datos"
      // es lo que habilitaba la vía de pérdida de datos silenciosa (guardar
      // encima de una lectura fallida borra los datos reales, ver
      // _saveEventResults). _loadErrors se descarta explícitamente en
      // saveEvent antes de escribir — nunca debe llegar a Firestore.
      const loadErrors = [];
      if (participants.error) loadErrors.push('participants');
      if (waitlist.error) loadErrors.push('waitlist');
      if (results.error) loadErrors.push('results');
      if (rounds.error) loadErrors.push('rounds');

      // Subcollections tienen prioridad; si están vacías, usar el doc principal (estructura vieja)
      return {
        ...baseEventData,
        participants: participants.items.length > 0 ? participants.items : (baseEventData.participants || []),
        waitlist: waitlist.items.length > 0 ? waitlist.items : (baseEventData.waitlist || []),
        results: results.items.length > 0 ? results.items : (baseEventData.results || []),
        rounds: rounds.items.length > 0 ? rounds.items : (baseEventData.rounds || []),
        ...(loadErrors.length > 0 ? { _loadErrors: loadErrors } : {})
      };
    } catch (error) {
      console.error("Error fetching event:", error);
      throw error;
    }
  }

  // Cargar participantes desde subcollection. Orden fiel vía
  // sortSubcollectionDocs (ver comentario ahí para el bug que arregla) —
  // antes ordenaba por `a.id.localeCompare(b.id)`, que rompe a partir de 11
  // documentos (p10 < p2 lexicográficamente).
  static async _loadEventParticipants(eventId) {
    try {
      const subcolRef = collection(db, "events", eventId, "participants");
      const snapshot = await getDocs(subcolRef);
      return {
        items: sortSubcollectionDocs(snapshot.docs, { prefix: 'p' }).map(doc => doc.data()),
        error: null
      };
    } catch (error) {
      console.error("Error loading participants:", error);
      return { items: [], error };
    }
  }

  // Cargar lista de espera desde subcollection
  static async _loadEventWaitlist(eventId) {
    try {
      const subcolRef = collection(db, "events", eventId, "waitlist");
      const snapshot = await getDocs(subcolRef);
      return {
        items: sortSubcollectionDocs(snapshot.docs, { prefix: 'w', orderField: 'waitlistPosition' }).map(doc => doc.data()),
        error: null
      };
    } catch (error) {
      console.error("Error loading waitlist:", error);
      return { items: [], error };
    }
  }

  // Cargar resultados desde subcollection
  static async _loadEventResults(eventId) {
    try {
      const subcolRef = collection(db, "events", eventId, "results");
      const snapshot = await getDocs(subcolRef);
      return {
        items: sortSubcollectionDocs(snapshot.docs, { prefix: 'r', orderField: 'position' }).map(doc => doc.data()),
        error: null
      };
    } catch (error) {
      console.error("Error loading results:", error);
      return { items: [], error };
    }
  }

  // Cargar rondas desde subcollection
  static async _loadEventRounds(eventId) {
    try {
      const subcolRef = collection(db, "events", eventId, "rounds");
      const snapshot = await getDocs(subcolRef);
      return {
        items: sortSubcollectionDocs(snapshot.docs, { prefix: 'rnd', orderField: 'roundNumber' }).map(doc => doc.data()),
        error: null
      };
    } catch (error) {
      console.error("Error loading rounds:", error);
      return { items: [], error };
    }
  }

  // Obtener todos los eventos especiales - SIN CARGAR DATOS ANIDADOS (más rápido)
  // allOrgs: true → sin filtro de orgId (solo para la vista agregada de la
  // URL raíz, que muestra eventos de todas las organizaciones — ver SPEC-3).
  static async getEvents({ allOrgs = false } = {}) {
    try {
      const q = allOrgs
        ? collection(db, "events")
        : query(collection(db, "events"), where("orgId", "==", currentOrgId));
      const eventsSnapshot = await getDocs(q);

      // Cargar datos completos (incluyendo subcollections) para todos los eventos en paralelo
      const events = await Promise.all(
        eventsSnapshot.docs.map(async (docSnap) => {
          const data = { id: docSnap.id, ...docSnap.data() };

          // Siempre cargar subcollections — tienen prioridad sobre el doc principal
          const [participants, waitlist, results, rounds] = await Promise.all([
            this._loadEventParticipants(docSnap.id),
            this._loadEventWaitlist(docSnap.id),
            this._loadEventResults(docSnap.id),
            this._loadEventRounds(docSnap.id)
          ]);

          const loadErrors = [];
          if (participants.error) loadErrors.push('participants');
          if (waitlist.error) loadErrors.push('waitlist');
          if (results.error) loadErrors.push('results');
          if (rounds.error) loadErrors.push('rounds');

          return {
            ...data,
            participants: participants.items.length > 0 ? participants.items : (data.participants || []),
            waitlist: waitlist.items.length > 0 ? waitlist.items : (data.waitlist || []),
            results: results.items.length > 0 ? results.items : (data.results || []),
            rounds: rounds.items.length > 0 ? rounds.items : (data.rounds || []),
            ...(loadErrors.length > 0 ? { _loadErrors: loadErrors } : {})
          };
        })
      );

      return events;
    } catch (error) {
      console.error("Error fetching events: ", error);
      throw error;
    }
  }

  // Guardar múltiples eventos (redirige a saveEvent para mantener consistencia)
  static async saveEvents(events) {
    try {
      await Promise.all(events.map(event => this.saveEvent(event)));
      return { success: true };
    } catch (error) {
      console.error("Error saving events: ", error);
      throw error;
    }
  }

  // Guardar un solo evento (crear o actualizar) - OPTIMIZADO CON SUBCOLLECTIONS
  static async saveEvent(event) {
    try {
      const eventId = String(event.id);

      // Separar datos grandes que irán en subcollections. `_loadErrors`
      // (CA-2.6, banner de error de lectura) y `_uid` (identidad estable de
      // fila usada por PositionInput/key en la UI) son transitorios de
      // cliente — NUNCA deben persistirse en Firestore, se descartan aquí
      // explícitamente.
      const { participants, waitlist, results, rounds, _loadErrors, ...baseEventData } = event;

      // Agregar timestamp — orgId siempre se estampa aquí (no se confía en
      // que el estado de la UI lo preserve; saveEvent reemplaza el doc completo)
      const eventData = {
        ...baseEventData,
        orgId: currentOrgId,
        updatedAt: new Date().toISOString(),
        participantCount: (participants || []).length,
        waitlistCount: (waitlist || []).length,
        roundCount: (rounds || []).length
      };

      // Guardar documento principal (mucho más pequeño)
      await setDoc(doc(collection(db, "events"), eventId), eventData);

      // Siempre guardar subcollections (aunque estén vacías, para limpiar datos anteriores)
      await Promise.all([
        this._saveEventParticipants(eventId, participants || []),
        this._saveEventWaitlist(eventId, waitlist || []),
        this._saveEventResults(eventId, results || []),
        this._saveEventRounds(eventId, rounds || [])
      ]);

      return { success: true };
    } catch (error) {
      console.error("Error saving event:", error);
      throw error;
    }
  }

  // Guardar participantes en subcollection
  static async _saveEventParticipants(eventId, participants) {
    try {
      const subcolRef = collection(db, "events", eventId, "participants");

      // Limpiar participantes anteriores
      const existing = await getDocs(subcolRef);
      const deletePromises = existing.docs.map(doc => deleteDoc(doc.ref));
      await Promise.all(deletePromises);

      // Guardar nuevos participantes
      const savePromises = participants.map((p, idx) =>
        setDoc(doc(subcolRef, `p${idx}`), { ...p, savedAt: new Date().toISOString() })
      );
      await Promise.all(savePromises);
    } catch (error) {
      console.error("Error saving participants:", error);
      throw error;
    }
  }

  // Guardar lista de espera en subcollection
  static async _saveEventWaitlist(eventId, waitlist) {
    try {
      const subcolRef = collection(db, "events", eventId, "waitlist");

      const existing = await getDocs(subcolRef);
      const deletePromises = existing.docs.map(doc => deleteDoc(doc.ref));
      await Promise.all(deletePromises);

      const savePromises = waitlist.map((w, idx) =>
        setDoc(doc(subcolRef, `w${idx}`), { ...w, savedAt: new Date().toISOString() })
      );
      await Promise.all(savePromises);
    } catch (error) {
      console.error("Error saving waitlist:", error);
      throw error;
    }
  }

  // Guardar resultados en subcollection
  static async _saveEventResults(eventId, results) {
    try {
      const subcolRef = collection(db, "events", eventId, "results");

      const existing = await getDocs(subcolRef);
      const deletePromises = existing.docs.map(doc => deleteDoc(doc.ref));
      await Promise.all(deletePromises);

      // `_uid` es una identidad estable generada en cliente (Bloque 3, ver
      // eventsAdmin/page.js) solo para que React no pierda el foco al
      // reordenar filas — nunca debe persistirse en Firestore, se descarta
      // aquí explícitamente antes de escribir.
      const savePromises = results.map((r, idx) => {
        const { _uid, ...cleanResult } = r;
        return setDoc(doc(subcolRef, `r${idx}`), { ...cleanResult, position: idx + 1, savedAt: new Date().toISOString() });
      });
      await Promise.all(savePromises);
    } catch (error) {
      console.error("Error saving results:", error);
      throw error;
    }
  }

  // Guardar rondas en subcollection
  static async _saveEventRounds(eventId, rounds) {
    try {
      const subcolRef = collection(db, "events", eventId, "rounds");

      const existing = await getDocs(subcolRef);
      const deletePromises = existing.docs.map(doc => deleteDoc(doc.ref));
      await Promise.all(deletePromises);

      const savePromises = rounds.map((round, idx) =>
        setDoc(doc(subcolRef, `rnd${idx}`), {
          ...round,
          roundNumber: idx + 1,
          savedAt: new Date().toISOString()
        })
      );
      await Promise.all(savePromises);
    } catch (error) {
      console.error("Error saving rounds:", error);
      throw error;
    }
  }

  // Eliminar un evento por id - OPTIMIZADO PARA SUBCOLLECTIONS
  static async deleteEvent(eventId) {
    try {
      const eventId_str = String(eventId);
      const eventRef = doc(collection(db, "events"), eventId_str);

      // Eliminar subcollections
      const subcollections = ["participants", "waitlist", "results", "rounds"];
      const deletePromises = [];

      for (const subcol of subcollections) {
        const subcolRef = collection(db, "events", eventId_str, subcol);
        const docs = await getDocs(subcolRef);
        docs.forEach(doc => {
          deletePromises.push(deleteDoc(doc.ref));
        });
      }

      // Esperar a que se eliminen todos los documentos en subcollections
      await Promise.all(deletePromises);

      // Eliminar el documento principal
      await deleteDoc(eventRef);

      return { success: true };
    } catch (error) {
      console.error("Error deleting event: ", error);
      throw error;
    }
  }

  // Agregar un participante a un evento - COMPATIBLE CON VIEJA Y NUEVA ESTRUCTURA
  static async addEventParticipant(eventId, participantData) {
    try {
      const eventId_str = String(eventId);
      const eventRef = doc(db, "events", eventId_str);
      const eventSnap = await getDoc(eventRef);

      if (!eventSnap.exists()) {
        throw new Error("Evento no encontrado");
      }

      const eventData = eventSnap.data();

      // Siempre leer desde subcollections; si están vacías, usar el doc principal (estructura vieja)
      const [subParticipants, subWaitlist] = await Promise.all([
        this._loadEventParticipants(eventId_str),
        this._loadEventWaitlist(eventId_str)
      ]);

      const currentParticipants = subParticipants.items.length > 0 ? subParticipants.items : (eventData.participants || []);
      const currentWaitlist = subWaitlist.items.length > 0 ? subWaitlist.items : (eventData.waitlist || []);

      // Verificar si el participante ya existe
      const existsInMain = currentParticipants.some(p => p.gt7Id === participantData.gt7Id);
      if (existsInMain) {
        throw new Error("Este GT7 ID ya está registrado en el evento");
      }
      const existsInWaitlist = currentWaitlist.some(p => p.gt7Id === participantData.gt7Id);
      if (existsInWaitlist) {
        throw new Error("Este GT7 ID ya está en la lista de reservas");
      }

      const maxParticipants = eventData.maxParticipants;
      const isFull = maxParticipants && currentParticipants.length >= maxParticipants;

      const newParticipant = {
        ...participantData,
        registeredAt: new Date().toISOString()
      };

      // Inscripción pública (sin sesión): solo puede CREAR un documento
      // nuevo en la subcolección, nunca borrar/regenerar los existentes
      // (firestore.rules exige isOrgAdmin para update/delete ahí). Antes
      // esto pasaba por _saveEventParticipants/_saveEventWaitlist, que
      // borran y recrean TODA la subcolección — funciona para el admin
      // (guardado masivo autenticado) pero le devuelve "missing or
      // insufficient permissions" a cualquier inscripción pública que no
      // sea la primera del evento, porque el borrado de los docs ya
      // existentes queda denegado. El id incluye un timestamp para que
      // `_loadEventParticipants`/`_loadEventWaitlist` (que ordenan por id)
      // seguian reflejando el orden real de inscripción.
      if (isFull) {
        const waitlistPosition = currentWaitlist.length + 1;
        const entryId = `w${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

        await Promise.all([
          setDoc(doc(db, "events", eventId_str, "waitlist", entryId), { ...newParticipant, waitlistPosition, savedAt: new Date().toISOString() }),
          updateDoc(eventRef, { waitlistCount: currentWaitlist.length + 1, updatedAt: new Date().toISOString() })
        ]);

        return { success: true, waitlisted: true, position: waitlistPosition, participant: newParticipant };
      }

      const participantId = `p${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      await Promise.all([
        setDoc(doc(db, "events", eventId_str, "participants", participantId), { ...newParticipant, savedAt: new Date().toISOString() }),
        updateDoc(eventRef, { participantCount: currentParticipants.length + 1, updatedAt: new Date().toISOString() })
      ]);

      return { success: true, waitlisted: false, participant: newParticipant };
    } catch (error) {
      console.error("Error adding participant:", error);
      throw error;
    }
  }

  // ========================================
  // CHAMPIONSHIPS METHODS
  // ========================================

  /**
   * Obtener todos los campeonatos
   */
  // allOrgs: true → sin filtro de orgId (vista agregada de la URL raíz).
  static async getChampionships({ allOrgs = false } = {}) {
    try {
      const championshipsCol = collection(db, "championships");
      const q = query(championshipsCol, orderBy("createdAt", "desc"));
      const snapshot = await getDocs(q);

      // Filtro por orgId en cliente (no en la query): combinar where(orgId)
      // con el orderBy(createdAt) existente exigiría un índice compuesto
      // nuevo en Firestore. Con el volumen actual (unos pocos campeonatos)
      // filtrar aquí es más seguro que desplegar un índice sin poder
      // validarlo antes. Reevaluar si el volumen de datos crece (ver
      // 02-ESPECIFICACIONES.md SPEC-2).
      const all = snapshot.docs.map(doc => Championship.fromFirestore(doc.id, doc.data()));
      return allOrgs ? all : all.filter(c => c.orgId === currentOrgId);
    } catch (error) {
      console.error("Error fetching championships:", error);
      throw error;
    }
  }

  /**
   * Obtener un campeonato por ID
   */
  static async getChampionship(championshipId) {
    try {
      const docRef = doc(db, "championships", championshipId);
      const docSnap = await getDoc(docRef);

      if (docSnap.exists()) {
        return Championship.fromFirestore(docSnap.id, docSnap.data());
      }
      return null;
    } catch (error) {
      console.error("Error fetching championship:", error);
      throw error;
    }
  }

  /**
   * Obtener campeonatos activos
   */
  static async getActiveChampionships() {
    try {
      const championshipsCol = collection(db, "championships");
      const q = query(
        championshipsCol,
        where("status", "==", "active"),
        orderBy("startDate", "desc")
      );
      const snapshot = await getDocs(q);

      // Filtro por orgId en cliente — mismo motivo que getChampionships().
      return snapshot.docs
        .map(doc => Championship.fromFirestore(doc.id, doc.data()))
        .filter(c => c.orgId === currentOrgId);
    } catch (error) {
      console.error("Error fetching active championships:", error);
      throw error;
    }
  }

  /**
   * Crear un nuevo campeonato
   */
  static async createChampionship(championshipData, { orgId = null } = {}) {
    try {
      // orgId explícito: una nueva edición va siempre en la organización de la
      // anterior, aunque el admin tenga otra seleccionada.
      const championship = new Championship({ ...championshipData, orgId: orgId || currentOrgId });
      const validation = championship.validate();

      if (!validation.isValid) {
        throw new Error(validation.errors.join(', '));
      }

      const docRef = await addDoc(
        collection(db, "championships"),
        sinUndefined(championship.toFirestore())
      );

      return {
        success: true,
        id: docRef.id,
        championship: Championship.fromFirestore(docRef.id, championship.toFirestore())
      };
    } catch (error) {
      console.error("Error creating championship:", error);
      throw error;
    }
  }

  /**
   * Actualizar un campeonato
   */
  static async updateChampionship(championshipId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId);
      // Firestore rechaza el documento entero si algún campo vale `undefined`
      // (pasó con preQualy.rules.raceSlipstream): se descartan esos campos.
      const updateData = sinUndefined({
        ...updates,
        updatedAt: new Date().toISOString()
      });

      await updateDoc(docRef, updateData);

      return { success: true };
    } catch (error) {
      console.error("Error updating championship:", error);
      throw error;
    }
  }

  /**
   * Eliminar un campeonato
   */
  static async deleteChampionship(championshipId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting championship:", error);
      throw error;
    }
  }

  // ========================================
  // TEAMS METHODS (con championshipId)
  // ========================================

  /**
   * Obtener equipos de un campeonato
   */
  static async getTeamsByChampionship(championshipId) {
    try {
      const teamsCol = collection(db, "championships", championshipId, "teams");
      const snapshot = await getDocs(teamsCol);

      return snapshot.docs.map(doc =>
        Team.fromFirestore(doc.id, doc.data())
      );
    } catch (error) {
      console.error("Error fetching teams:", error);
      throw error;
    }
  }

  /**
   * Crear un equipo en un campeonato
   */
  static async createTeam(championshipId, teamData) {
    try {
      const team = new Team({ ...teamData, championshipId });
      const validation = team.validate();

      if (!validation.isValid) {
        throw new Error(validation.errors.join(', '));
      }

      const docRef = await addDoc(
        collection(db, "championships", championshipId, "teams"),
        team.toFirestore()
      );

      return {
        success: true,
        id: docRef.id,
        team: Team.fromFirestore(docRef.id, team.toFirestore())
      };
    } catch (error) {
      console.error("Error creating team:", error);
      throw error;
    }
  }

  /**
   * Actualizar un equipo
   */
  static async updateTeam(championshipId, teamId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "teams", teamId);
      const updateData = {
        ...updates,
        updatedAt: new Date().toISOString()
      };

      await updateDoc(docRef, updateData);
      return { success: true };
    } catch (error) {
      console.error("Error updating team:", error);
      throw error;
    }
  }

  /**
   * Eliminar un equipo
   */
  static async deleteTeam(championshipId, teamId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId, "teams", teamId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting team:", error);
      throw error;
    }
  }

  // ========================================
  // TRACKS METHODS (con championshipId)
  // ========================================

  /**
   * Obtener pistas de un campeonato
   */
  static async getTracksByChampionship(championshipId) {
    try {
      const tracksCol = collection(db, "championships", championshipId, "tracks");
      const q = query(tracksCol, orderBy("round", "asc"));
      const snapshot = await getDocs(q);

      return snapshot.docs.map(doc =>
        Track.fromFirestore(doc.id, doc.data())
      );
    } catch (error) {
      console.error("Error fetching tracks:", error);
      throw error;
    }
  }

  /**
   * Crear una pista en un campeonato
   */
  static async createTrack(championshipId, trackData) {
    try {
      const track = new Track({ ...trackData, championshipId });
      const validation = track.validate();

      if (!validation.isValid) {
        throw new Error(validation.errors.join(', '));
      }

      const docRef = await addDoc(
        collection(db, "championships", championshipId, "tracks"),
        track.toFirestore()
      );

      return {
        success: true,
        id: docRef.id,
        track: Track.fromFirestore(docRef.id, track.toFirestore())
      };
    } catch (error) {
      console.error("Error creating track:", error);
      throw error;
    }
  }

  /**
   * Actualizar una pista
   */
  static async updateTrack(championshipId, trackId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "tracks", trackId);
      const updateData = {
        ...updates,
        updatedAt: new Date().toISOString()
      };

      await updateDoc(docRef, updateData);
      return { success: true };
    } catch (error) {
      console.error("Error updating track:", error);
      throw error;
    }
  }

  /**
   * Eliminar una pista
   */
  static async deleteTrack(championshipId, trackId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId, "tracks", trackId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting track:", error);
      throw error;
    }
  }

  /**
   * Propaga el layoutImage actualizado del catálogo global a todos los campeonatos
   * que tengan una carrera con el mismo nombre de circuito.
   * @param {string} trackName - Nombre del circuito
   * @param {string} layoutImage - Nueva URL de imagen
   */
  static async propagateTrackImage(trackName, layoutImage) {
    try {
      const championships = await FirebaseService.getChampionships();
      const normalizedName = (trackName || '').trim().toLowerCase();
      const promises = championships.map(async (champ) => {
        const champTracks = await FirebaseService.getTracksByChampionship(champ.id);
        const matches = champTracks.filter(
          t => (t.name || '').trim().toLowerCase() === normalizedName
        );
        return Promise.all(
          matches.map(t =>
            FirebaseService.updateTrack(champ.id, t.id, { layoutImage })
          )
        );
      });
      await Promise.all(promises);
      return { success: true };
    } catch (error) {
      console.error('Error propagating track image:', error);
      // No lanzar — es una operación secundaria
    }
  }

  // ========================================
  // EVENTS METHODS (con championshipId)
  // ========================================

  /**
   * Obtener eventos de un campeonato
   */
  static async getEventsByChampionship(championshipId) {
    try {
      const eventsCol = collection(db, "championships", championshipId, "events");
      const q = query(eventsCol, orderBy("date", "desc"));
      const snapshot = await getDocs(q);

      return snapshot.docs.map(doc =>
        Event.fromFirestore(doc.id, doc.data())
      );
    } catch (error) {
      console.error("Error fetching events:", error);
      throw error;
    }
  }

  /**
   * Crear un evento en un campeonato
   */
  static async createEvent(championshipId, eventData) {
    try {
      const event = new Event({ ...eventData, championshipId });
      const validation = event.validate();

      if (!validation.isValid) {
        throw new Error(validation.errors.join(', '));
      }

      const docRef = await addDoc(
        collection(db, "championships", championshipId, "events"),
        event.toFirestore()
      );

      return {
        success: true,
        id: docRef.id,
        event: Event.fromFirestore(docRef.id, event.toFirestore())
      };
    } catch (error) {
      console.error("Error creating event:", error);
      throw error;
    }
  }

  /**
   * Actualizar un evento
   */
  static async updateEvent(championshipId, eventId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "events", eventId);
      const updateData = {
        ...updates,
        updatedAt: new Date().toISOString()
      };

      await updateDoc(docRef, updateData);
      return { success: true };
    } catch (error) {
      console.error("Error updating event:", error);
      throw error;
    }
  }

  /**
   * Eliminar un evento de un campeonato
   */
  static async deleteEventFromChampionship(championshipId, eventId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId, "events", eventId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting event:", error);
      throw error;
    }
  }

  // ========================================
  // PENALTIES METHODS (subcolección championships/{id}/penalties)
  // ========================================

  static async getPenaltiesByChampionship(championshipId) {
    try {
      const col = collection(db, "championships", championshipId, "penalties");
      const q = query(col, orderBy("appliedAt", "desc"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(doc => Penalty.fromFirestore(doc.id, doc.data()));
    } catch (error) {
      console.error("Error fetching penalties:", error);
      throw error;
    }
  }

  static async createPenalty(championshipId, penaltyData) {
    try {
      const penalty = new Penalty({ ...penaltyData, championshipId });
      const validation = penalty.validate();
      if (!validation.isValid) throw new Error(validation.errors.join(', '));

      const docRef = await addDoc(
        collection(db, "championships", championshipId, "penalties"),
        penalty.toFirestore()
      );
      return { success: true, id: docRef.id };
    } catch (error) {
      console.error("Error creating penalty:", error);
      throw error;
    }
  }

  static async updatePenalty(championshipId, penaltyId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "penalties", penaltyId);
      await updateDoc(docRef, { ...updates, updatedAt: new Date().toISOString() });
      return { success: true };
    } catch (error) {
      console.error("Error updating penalty:", error);
      throw error;
    }
  }

  static async deletePenalty(championshipId, penaltyId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId, "penalties", penaltyId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting penalty:", error);
      throw error;
    }
  }

  // ========================================
  // CLAIMS METHODS (subcolección championships/{id}/claims)
  // ========================================

  static async createClaim(championshipId, claimData) {
    try {
      const claim = new Claim({ ...claimData, championshipId });
      const validation = claim.validate();
      if (!validation.isValid) throw new Error(validation.errors.join(', '));
      const docRef = await addDoc(
        collection(db, "championships", championshipId, "claims"),
        claim.toFirestore()
      );
      return { success: true, id: docRef.id };
    } catch (error) {
      console.error("Error creating claim:", error);
      throw error;
    }
  }

  static async getClaimsByChampionship(championshipId) {
    try {
      const col = collection(db, "championships", championshipId, "claims");
      const q = query(col, orderBy("createdAt", "desc"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(doc => Claim.fromFirestore(doc.id, doc.data()));
    } catch (error) {
      console.error("Error fetching claims:", error);
      throw error;
    }
  }

  static async updateClaim(championshipId, claimId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "claims", claimId);
      await updateDoc(docRef, { ...updates, updatedAt: new Date().toISOString() });
      return { success: true };
    } catch (error) {
      console.error("Error updating claim:", error);
      throw error;
    }
  }

  // ========================================
  // APPEALS METHODS (subcolección championships/{id}/appeals)
  // ========================================

  static async createAppeal(championshipId, appealData) {
    try {
      const appeal = new Appeal({ ...appealData, championshipId });
      const validation = appeal.validate();
      if (!validation.isValid) throw new Error(validation.errors.join(', '));
      const docRef = await addDoc(
        collection(db, "championships", championshipId, "appeals"),
        appeal.toFirestore()
      );
      return { success: true, id: docRef.id };
    } catch (error) {
      console.error("Error creating appeal:", error);
      throw error;
    }
  }

  /**
   * Descargo del piloto acusado antes de resolver (reglamento 6.6.3). Uno por
   * piloto y reclamación: el id lo fija, y las reglas solo permiten crearlo.
   * createdAt lo pone el servidor para que el plazo sea fiable.
   */
  static async createDefense(championshipId, { claimId, accusedName, text, evidence = [] }) {
    const ref = doc(db, "championships", championshipId, "defenses", idDescargo(claimId, accusedName));
    await setDoc(ref, {
      claimId,
      accusedName,
      text: (text || "").trim(),
      evidence: (evidence || []).filter(Boolean),
      createdAt: serverTimestamp(),
    });
    return { success: true, id: ref.id };
  }

  static async getDefensesByChampionship(championshipId) {
    try {
      const snapshot = await getDocs(collection(db, "championships", championshipId, "defenses"));
      return snapshot.docs.map(d => {
        const data = d.data();
        return { id: d.id, ...data, createdAt: data.createdAt?.toDate ? data.createdAt.toDate().toISOString() : data.createdAt };
      });
    } catch (error) {
      console.error("Error fetching defenses:", error);
      return [];
    }
  }

  static async getAppealsByChampionship(championshipId) {
    try {
      // Consulta de un solo campo (orderBy) — no hay firestore.indexes.json
      // configurado en el proyecto, así que no hay vía para desplegar
      // índices compuestos (where + orderBy distintos campos fallaría).
      const col = collection(db, "championships", championshipId, "appeals");
      const q = query(col, orderBy("createdAt", "desc"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(doc => Appeal.fromFirestore(doc.id, doc.data()));
    } catch (error) {
      console.error("Error fetching appeals:", error);
      throw error;
    }
  }

  static async updateAppeal(championshipId, appealId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "appeals", appealId);
      await updateDoc(docRef, { ...updates, updatedAt: new Date().toISOString() });
      return { success: true };
    } catch (error) {
      console.error("Error updating appeal:", error);
      throw error;
    }
  }

  /**
   * Resuelve una alegación de forma segura frente a doble resolución
   * concurrente (E3.7): re-lee el documento dentro de la transacción y
   * exige que siga en 'pending' antes de escribir. Sin esto, dos admins
   * resolviendo a la vez podrían crear dos sanciones sustitutivas
   * descontando puntos por duplicado.
   */
  static async resolveAppealTransactional(championshipId, appealId, updates) {
    const appealRef = doc(db, "championships", championshipId, "appeals", appealId);
    try {
      await runTransaction(db, async (tx) => {
        const snap = await tx.get(appealRef);
        if (!snap.exists()) throw new Error("La alegación ya no existe");
        if (!['pending', 'reviewing'].includes(snap.data().status)) {
          throw new Error("Esta alegación ya fue resuelta por otra persona");
        }
        tx.update(appealRef, { ...updates, updatedAt: new Date().toISOString() });
      });
      return { success: true };
    } catch (error) {
      console.error("Error resolving appeal:", error);
      throw error;
    }
  }

  // ========================================
  // DIVISIONS METHODS (subcolección championships/{id}/divisions)
  // ========================================

  // ── Imágenes de campeones (src/app/utils/podiumImages.js) ──────────────
  static async getPodiumImages(championshipId) {
    try {
      const snapshot = await getDocs(collection(db, "championships", championshipId, "podiumImages"));
      return snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error("Error fetching podium images:", error);
      return [];
    }
  }

  /**
   * Pide a la IA la imagen de una sala (la genera la función
   * generar_imagen_podio al ver status 'generando').
   */
  static async requestPodiumImage(championshipId, clave, datos) {
    const ahora = new Date().toISOString();
    await setDoc(doc(db, "championships", championshipId, "podiumImages", clave), {
      ...datos, status: "generando", source: "ia", imageUrl: null, error: null, requestedAt: ahora, updatedAt: ahora,
    }, { merge: true });
  }

  /** Sube una imagen propia como imagen de campeones de una sala. */
  static async uploadPodiumImage(championshipId, clave, file, datos) {
    const extension = (file.name?.split(".").pop() || "png").toLowerCase();
    const url = await this.uploadImage(file, `championships/${championshipId}/podios/${clave}-${Date.now()}.${extension}`);
    const ahora = new Date().toISOString();
    await setDoc(doc(db, "championships", championshipId, "podiumImages", clave), {
      ...datos, status: "lista", source: "subida", imageUrl: url, error: null, updatedAt: ahora,
    }, { merge: true });
    return url;
  }

  static async deletePodiumImage(championshipId, clave) {
    await deleteDoc(doc(db, "championships", championshipId, "podiumImages", clave));
  }

  static async getDivisionsByChampionship(championshipId) {
    try {
      const col = collection(db, "championships", championshipId, "divisions");
      const q = query(col, orderBy("order", "asc"));
      const snapshot = await getDocs(q);
      return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch (error) {
      console.error("Error fetching divisions:", error);
      throw error;
    }
  }

  static async createDivision(championshipId, divisionData) {
    try {
      const docRef = await addDoc(
        collection(db, "championships", championshipId, "divisions"),
        { ...divisionData, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
      );
      return { success: true, id: docRef.id };
    } catch (error) {
      console.error("Error creating division:", error);
      throw error;
    }
  }

  static async updateDivision(championshipId, divisionId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId, "divisions", divisionId);
      await updateDoc(docRef, { ...updates, updatedAt: new Date().toISOString() });
      return { success: true };
    } catch (error) {
      console.error("Error updating division:", error);
      throw error;
    }
  }

  static async deleteDivision(championshipId, divisionId) {
    try {
      await deleteDoc(doc(db, "championships", championshipId, "divisions", divisionId));
      return { success: true };
    } catch (error) {
      console.error("Error deleting division:", error);
      throw error;
    }
  }

  // ========================================
  // CHAMPIONSHIP REGISTRATION METHODS
  // ========================================

  /**
   * Enviar inscripción a un campeonato (acción pública del piloto)
   */
  static async submitRegistration(championshipId, data) {
    try {
      const docRef = doc(db, "championships", championshipId);
      const snap = await getDoc(docRef);
      if (!snap.exists()) throw new Error('Campeonato no encontrado');

      const champ = snap.data();
      const reg = champ.registration || {};
      const existing = (champ.registrations || []);

      // Fecha límite
      if (reg.deadline && new Date() > new Date(reg.deadline + 'T23:59:59')) {
        throw new Error('El plazo de inscripción ha vencido');
      }

      // Cupo lleno
      const approvedCount = existing.filter(r => r.status === 'approved').length;
      if (reg.maxParticipants > 0 && approvedCount >= reg.maxParticipants) {
        throw new Error('No hay cupos disponibles');
      }

      const isTeamReg = Array.isArray(data.drivers) && data.drivers.length > 0;

      if (isTeamReg) {
        // Duplicado en inscripción de equipo: verificar cada piloto individualmente
        const existingGt7Ids = new Set(
          existing.flatMap(r =>
            Array.isArray(r.drivers)
              ? r.drivers.map(d => d.gt7Id?.toLowerCase()).filter(Boolean)
              : [r.gt7Id?.toLowerCase()].filter(Boolean)
          )
        );
        for (const driver of data.drivers) {
          const dId = driver.gt7Id?.trim().toLowerCase();
          if (dId && existingGt7Ids.has(dId)) {
            throw new Error(`El piloto "${driver.gt7Id}" ya tiene una inscripción en este campeonato`);
          }
        }
      } else {
        // Duplicado (mismo gt7Id o psnId)
        const gt7Id = data.gt7Id?.trim().toLowerCase();
        const psnId = data.psnId?.trim().toLowerCase();
        const duplicada = existing.find(r =>
          (gt7Id && r.gt7Id?.toLowerCase() === gt7Id) ||
          (psnId && r.psnId?.toLowerCase() === psnId)
        );
        // Un veterano de la edición anterior ya está inscrito: lo que tiene
        // que hacer es confirmar su continuidad, no inscribirse de nuevo.
        if (duplicada?.carryover) throw new Error('Ya estás en esta edición por venir de la anterior: confirma tu continuidad con el botón «🔁 Confirmar mi continuidad».');
        if (duplicada) {
          // El formulario traduce el mensaje y lo adapta al estado: a un
          // piloto rechazado no se le puede decir que ya está inscrito.
          const error = new Error('Ya tienes una inscripción enviada para este campeonato');
          error.code = 'inscripcion-duplicada';
          error.estado = duplicada.status;
          error.piloto = duplicada.gt7Id || duplicada.psnId || '';
          throw error;
        }
      }

      const regData = {
        id: `reg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        ...data,
        status: reg.requiresApproval ? 'pending' : 'approved',
        createdAt: new Date().toISOString()
      };

      // Si es auto-approve, los pilotos se agregan a championship.drivers en
      // la MISMA escritura que registrations — firestore.rules solo permite
      // al público tocar ambos campos juntos (onlyAffects(['registrations',
      // 'drivers'])). Antes esto era un updateDoc separado tocando solo
      // `drivers`, que las rules siempre denegaron ("missing or
      // insufficient permissions") para cualquier campeonato con
      // requiresApproval=false.
      const updatePayload = { registrations: arrayUnion(regData) };

      if (!reg.requiresApproval) {
        if (isTeamReg) {
          // Equipo: agregar cada piloto a championship.drivers
          const existingDrivers = champ.drivers || [];
          const existingNames = new Set(existingDrivers.map(d => d.name?.toLowerCase()));
          const toAdd = data.drivers
            .map(d => ({ name: d.gt7Id || d.psnId, category: d.category || '' }))
            .filter(d => d.name && !existingNames.has(d.name.toLowerCase()));
          if (toAdd.length > 0) {
            updatePayload.drivers = [...existingDrivers, ...toAdd];
          }
        } else if (!champ.settings?.isTeamChampionship) {
          const driverName = data.gt7Id || data.psnId || data.name || 'Piloto';
          const existingDrivers = champ.drivers || [];
          const alreadyDriver = existingDrivers.some(
            d => d.name?.toLowerCase() === driverName.toLowerCase()
          );
          if (!alreadyDriver) {
            updatePayload.drivers = arrayUnion({ name: driverName, category: data.category || '' });
          }
        }
      }

      await updateDoc(docRef, updatePayload);

      return { success: true, registration: regData };
    } catch (error) {
      console.error('Error submitting registration:', error);
      throw error;
    }
  }

  /**
   * Alta manual de un piloto por el admin (inscripción individual).
   *
   * A diferencia de submitRegistration, no mira la fecha límite ni el cupo:
   * es la vía para las excepciones (p. ej. abrir una tercera división con la
   * inscripción ya cerrada). Queda aprobada y marcada como alta del admin.
   * Sí rechaza duplicados por GT7 ID o PSN.
   *
   * @param {{gt7Id: string, psnId?: string, category?: string, country?: string, notes?: string}} data
   */
  static async adminAddRegistration(championshipId, data) {
    const docRef = doc(db, 'championships', championshipId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error('Campeonato no encontrado');
    const champ = snap.data();
    if (champ.settings?.isTeamChampionship) throw new Error('En un campeonato por equipos los pilotos se añaden desde su equipo');

    const gt7Id = (data.gt7Id || '').trim();
    const psnId = (data.psnId || '').trim();
    if (!gt7Id) throw new Error('Falta el GT7 ID');
    const existentes = champ.registrations || [];
    const repetido = existentes.find(r =>
      [r.gt7Id, r.psnId, r.name].some(v => v && (v.toLowerCase() === gt7Id.toLowerCase() || (psnId && v.toLowerCase() === psnId.toLowerCase())))
    );
    if (repetido) throw new Error(`Ya existe una inscripción de ${repetido.gt7Id || repetido.psnId} (${repetido.status})`);

    const ahora = new Date().toISOString();
    const regData = {
      id: `reg_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
      gt7Id,
      psnId,
      ...(data.category ? { category: data.category } : {}),
      ...(data.country ? { country: data.country } : {}),
      ...(data.notes ? { adminNotes: data.notes } : {}),
      status: 'approved',
      addedByAdmin: true,
      createdAt: ahora,
      reviewedAt: ahora,
    };
    const drivers = champ.drivers || [];
    const yaEsPiloto = drivers.some(d => d.name?.toLowerCase() === gt7Id.toLowerCase());
    await updateDoc(docRef, {
      registrations: [...existentes, regData],
      ...(yaEsPiloto ? {} : { drivers: [...drivers, { name: gt7Id, category: data.category || '' }] }),
      updatedAt: ahora,
    });
    return { success: true, registration: regData };
  }

  /**
   * Actualizar estado de una o varias inscripciones (acción admin)
   * @param {string} championshipId
   * @param {Array<{id: string, status: string}>} updates
   */
  static async updateRegistrations(championshipId, updates) {
    try {
      const docRef = doc(db, "championships", championshipId);
      const snap = await getDoc(docRef);
      if (!snap.exists()) throw new Error('Campeonato no encontrado');

      const champ = snap.data();
      const registrations = [...(champ.registrations || [])];
      const reviewedAt = new Date().toISOString();

      const updMap = Object.fromEntries(updates.map(u => [u.id, u.status]));
      const updatedRegistrations = registrations.map(r =>
        updMap[r.id] ? { ...r, status: updMap[r.id], reviewedAt } : r
      );

      // Al aprobar: agregar pilotos a championship.drivers
      let driversToAdd = [];
      const existingDriverNames = new Set(
        (champ.drivers || []).map(d => d.name?.toLowerCase())
      );
      updates
        .filter(u => u.status === 'approved')
        .forEach(u => {
          const reg = registrations.find(r => r.id === u.id);
          if (!reg) return;
          if (Array.isArray(reg.drivers) && reg.drivers.length > 0) {
            // Inscripción de equipo: agregar cada piloto
            reg.drivers.forEach(d => {
              const name = d.gt7Id || d.psnId;
              if (name && !existingDriverNames.has(name.toLowerCase())) {
                driversToAdd.push({ name, category: d.category || '' });
                existingDriverNames.add(name.toLowerCase());
              }
            });
          } else if (!champ.settings?.isTeamChampionship) {
            // Inscripción individual
            const driverName = reg.name || reg.psnId || reg.gt7Id;
            if (driverName && !existingDriverNames.has(driverName.toLowerCase())) {
              driversToAdd.push({ name: driverName, category: reg.category || '' });
              existingDriverNames.add(driverName.toLowerCase());
            }
          }
        });

      const updatePayload = { registrations: updatedRegistrations };
      if (driversToAdd.length > 0) {
        updatePayload.drivers = [...(champ.drivers || []), ...driversToAdd];
      }

      await updateDoc(docRef, updatePayload);
      return { success: true, addedDrivers: driversToAdd.length };
    } catch (error) {
      console.error('Error updating registrations:', error);
      throw error;
    }
  }

  /**
   * Da de baja a un piloto con inscripción individual (no de equipo): quita
   * su registro de `registrations`, su entrada en `drivers`, y lo remueve de
   * cualquier división a la que estuviera asignado — libera el cupo y deja
   * de contar en clasificaciones futuras. Los resultados ya corridos
   * (`track.points`/`track.results`) se preservan intencionalmente: dar de
   * baja no debe alterar el historial de carreras ya disputadas.
   *
   * No soporta inscripciones de equipo (`reg.drivers[]`) — quitar a un
   * piloto de un roster de equipo es un flujo distinto (editar el equipo),
   * no "dar de baja" del campeonato completo.
   *
   * @param {string} championshipId
   * @param {string} registrationId - r.id de la entrada en registrations[]
   * @param {Array} divisions - divisiones ya cargadas del campeonato (para no releer)
   */
  static async withdrawRegistration(championshipId, registrationId, divisions = []) {
    const docRef = doc(db, 'championships', championshipId);
    const snap = await getDoc(docRef);
    if (!snap.exists()) throw new Error('Campeonato no encontrado');
    const champ = snap.data();

    const reg = (champ.registrations || []).find(r => r.id === registrationId);
    if (!reg) throw new Error('Inscripción no encontrada');
    if (Array.isArray(reg.drivers) && reg.drivers.length > 0) {
      throw new Error('Esta es una inscripción de equipo — edita el roster del equipo en vez de dar de baja aquí');
    }

    // Mismos 3 identificadores con los que se guardó en drivers[]/division.drivers[]
    // al aprobar (ver updateRegistrations) — hay que cubrir los 3 para no dejar huérfanos.
    const identifiers = [reg.name, reg.psnId, reg.gt7Id].filter(Boolean);

    const updatedRegistrations = (champ.registrations || []).filter(r => r.id !== registrationId);
    const updatedDrivers = (champ.drivers || []).filter(d => !identifiers.includes(d.name));
    await updateDoc(docRef, { registrations: updatedRegistrations, drivers: updatedDrivers });

    const affectedDivisions = divisions.filter(d => (d.drivers || []).some(name => identifiers.includes(name)));
    await Promise.all(affectedDivisions.map(d =>
      FirebaseService.updateDivision(championshipId, d.id, {
        drivers: (d.drivers || []).filter(name => !identifiers.includes(name)),
      })
    ));

    return { removedFromDivisions: affectedDivisions.map(d => d.name) };
  }

  /**
   * Da de baja a UN piloto dentro del roster de un equipo (campeonato por
   * equipos, `championship.settings.isTeamChampionship`). A diferencia de
   * las inscripciones individuales, aquí un piloto vive en hasta 3
   * ubicaciones desconectadas entre sí (sin IDs relacionales, todo se
   * cruza por nombre = gt7Id||psnId, mismo criterio que el resto del
   * modelo de datos):
   *   1. `teams/{teamId}.drivers[]` — el roster real que usa DriversTab/
   *      standingsCalculator para clasificación por equipos.
   *   2. `championship.registrations[].drivers[]` — la inscripción de
   *      equipo original; si era el último piloto de esa inscripción, se
   *      elimina el registro completo (equipo sin pilotos ya no tiene
   *      sentido como inscripción activa).
   *   3. `championship.drivers[]` — lista plana que también alimenta la
   *      clasificación individual (ver standingsCalculator.getAllDrivers);
   *      sin esta limpieza el piloto seguiría puntuando ahí aunque ya no
   *      esté en su equipo.
   * Más `division.drivers[]` si estaba asignado a una sala, igual que en
   * withdrawRegistration. Preserva track.points/results a propósito.
   *
   * @param {string} championshipId
   * @param {string} teamId
   * @param {string} driverName - team.drivers[].name a quitar
   * @param {Array} divisions - divisiones ya cargadas (para no releer)
   */
  static async withdrawTeamDriver(championshipId, teamId, driverName, divisions = []) {
    const champRef = doc(db, 'championships', championshipId);
    const teamRef = doc(db, 'championships', championshipId, 'teams', teamId);
    const [champSnap, teamSnap] = await Promise.all([getDoc(champRef), getDoc(teamRef)]);
    if (!champSnap.exists()) throw new Error('Campeonato no encontrado');
    if (!teamSnap.exists()) throw new Error('Equipo no encontrado');

    const champ = champSnap.data();
    const team = teamSnap.data();

    const updatedTeamDrivers = (team.drivers || []).filter(d => d.name !== driverName);
    await updateDoc(teamRef, { drivers: updatedTeamDrivers });

    const updatedRegistrations = (champ.registrations || [])
      .map(r => {
        if (r.teamName !== team.name || !Array.isArray(r.drivers)) return r;
        return { ...r, drivers: r.drivers.filter(d => (d.gt7Id || d.psnId) !== driverName) };
      })
      .filter(r => !(r.teamName === team.name && Array.isArray(r.drivers) && r.drivers.length === 0));

    const updatedChampDrivers = (champ.drivers || []).filter(d => d.name !== driverName);
    await updateDoc(champRef, { registrations: updatedRegistrations, drivers: updatedChampDrivers });

    const affectedDivisions = divisions.filter(d => (d.drivers || []).includes(driverName));
    await Promise.all(affectedDivisions.map(d =>
      FirebaseService.updateDivision(championshipId, d.id, {
        drivers: (d.drivers || []).filter(name => name !== driverName),
      })
    ));

    return { removedFromDivisions: affectedDivisions.map(d => d.name) };
  }

  /**
   * Guardar resultados de Pre-Qualy en el campeonato
   * @param {string} championshipId
   * @param {Array<{driverName: string, time: string, classified: boolean}>} results
   */
  static async savePreQualyResults(championshipId, results) {
    try {
      const docRef = doc(db, 'championships', championshipId);
      // Cada fila se reengancha a su inscrito actual y queda una por piloto:
      // los editores podían reenviar filas con la clave de antes de corregir
      // un GT7 ID o PSN, y el piloto salía duplicado (utils/preQualy.js).
      const snap = await getDoc(docRef);
      const normalizados = normalizarResultadosPreQualy(results, snap.data()?.registrations || []);
      await updateDoc(docRef, {
        'preQualy.results': normalizados
      });
      return { success: true };
    } catch (error) {
      console.error('Error saving pre-qualy results:', error);
      throw error;
    }
  }

  /**
   * Editar datos de una inscripción específica (gt7Id, psnId, etc.)
   * @param {string} championshipId
   * @param {string} registrationId
   * @param {Object} updates - Campos a actualizar (gt7Id, psnId, ...)
   */
  static async updateRegistrationData(championshipId, registrationId, updates) {
    try {
      const docRef = doc(db, 'championships', championshipId);
      const snap = await getDoc(docRef);
      if (!snap.exists()) throw new Error('Campeonato no encontrado');

      const registrations = snap.data().registrations || [];
      const updated = registrations.map(r =>
        r.id === registrationId ? { ...r, ...updates, updatedAt: new Date().toISOString() } : r
      );

      await updateDoc(docRef, { registrations: updated });
      return { success: true };
    } catch (error) {
      console.error('Error updating registration data:', error);
      throw error;
    }
  }

  /**
   * Renombra a un piloto en TODAS las ubicaciones del modelo de datos donde
   * su identificador vive denormalizado — sin ningún ID relacional, todo se
   * cruza por el nombre = name||psnId||gt7Id (ver DivisionsTab.js/
   * standingsCalculator.js). Necesario porque editar el GT7 ID/PSN ID de una
   * inscripción (RegistrationsTab "✏️ Editar datos") por sí solo NO
   * actualiza nada más: el piloto seguiría apareciendo bajo el identificador
   * viejo en su división, sus resultados ya cargados, y cualquier
   * reclamación/sanción donde participe — el mismo problema que obligó a
   * corregir "Zeus GM" a mano con un script (ver scripts/
   * rename-driver-zeusguerrero.js).
   *
   * Se intenta renombrar CADA identificador antiguo candidato (puede haber
   * más de uno: name/psnId/gt7Id previos a la edición) — renombrar una
   * clave que no existe en un lugar dado es un no-op seguro, así que no
   * hace falta saber de antemano cuál de los 3 estaba realmente en uso.
   *
   * @param {string} championshipId
   * @param {string[]} oldKeys - identificadores previos a la edición (name/psnId/gt7Id)
   * @param {string} newKey - nuevo identificador canónico (gt7Id corregido)
   * @returns {Promise<{renamed: boolean}>}
   */
  static async renameDriverEverywhere(championshipId, oldKeys, newKey, { claveSala } = {}) {
    // Las salas guardan al piloto por name || psnId || gt7Id (DivisionsTab),
    // no por el GT7 ID: corregir solo el GT7 ID de alguien con PSN no debe
    // cambiar cómo figura en su sala.
    const nuevoEnSala = claveSala || newKey;
    const candidates = [...new Set(oldKeys)].filter(k => k && k !== newKey);
    if (candidates.length === 0) return { renamed: false };

    const isOld = (v) => candidates.includes(v);
    const renameMapKeys = (map = {}) => {
      const out = { ...map };
      candidates.forEach(oldKey => {
        if (oldKey in out) {
          out[newKey] = out[oldKey];
          delete out[oldKey];
        }
      });
      return out;
    };
    const renameArrayEntries = (arr = []) => arr.map(v => isOld(v) ? newKey : v);
    const renameSingleValue = (v) => isOld(v) ? newKey : v;

    const renameSessionResult = (res = {}) => ({
      ...res,
      ...(res.racePositions ? { racePositions: renameMapKeys(res.racePositions) } : {}),
      ...(res.racePoints ? { racePoints: renameMapKeys(res.racePoints) } : {}),
      ...(res.sprintPositions ? { sprintPositions: renameMapKeys(res.sprintPositions) } : {}),
      ...(res.sprintPoints ? { sprintPoints: renameMapKeys(res.sprintPoints) } : {}),
      ...(res.qualifying ? {
        qualifying: {
          ...res.qualifying,
          ...(res.qualifying.top3 ? {
            top3: {
              ...res.qualifying.top3,
              ...(res.qualifying.top3.first !== undefined ? { first: renameSingleValue(res.qualifying.top3.first) } : {}),
              ...(res.qualifying.top3.second !== undefined ? { second: renameSingleValue(res.qualifying.top3.second) } : {}),
              ...(res.qualifying.top3.third !== undefined ? { third: renameSingleValue(res.qualifying.top3.third) } : {}),
            }
          } : {}),
          ...(res.qualifying.points ? { points: renameMapKeys(res.qualifying.points) } : {}),
        }
      } : {}),
      ...(res.fastestLap ? {
        fastestLap: {
          ...res.fastestLap,
          ...(res.fastestLap.driver !== undefined ? { driver: renameSingleValue(res.fastestLap.driver) } : {}),
          ...(res.fastestLap.points ? { points: renameMapKeys(res.fastestLap.points) } : {}),
        }
      } : {}),
    });

    const batch = writeBatch(db);
    let touched = false;

    const champRef = doc(db, 'championships', championshipId);
    const champSnap = await getDoc(champRef);
    if (!champSnap.exists()) throw new Error('Campeonato no encontrado');
    const champ = champSnap.data();

    // 1) championship.drivers[]
    const updatedDrivers = (champ.drivers || []).map(d => isOld(d.name) ? { ...d, name: newKey } : d);
    if (JSON.stringify(updatedDrivers) !== JSON.stringify(champ.drivers || [])) {
      batch.update(champRef, { drivers: updatedDrivers });
      touched = true;
    }

    // 2) championship.preQualy.results[]: su clave es name || psnId || gt7Id
    // (no newKey) y la fila guarda además el gt7Id, así que se reengancha al
    // inscrito ya actualizado en lugar de renombrarse a ciegas.
    if (Array.isArray(champ.preQualy?.results) && champ.preQualy.results.length > 0) {
      const updatedResults = normalizarResultadosPreQualy(champ.preQualy.results, champ.registrations || []);
      if (JSON.stringify(updatedResults) !== JSON.stringify(champ.preQualy.results)) {
        batch.update(champRef, { 'preQualy.results': updatedResults });
        touched = true;
      }
    }

    // 3) divisions/{divId}.drivers[]
    const divsSnap = await getDocs(collection(db, 'championships', championshipId, 'divisions'));
    divsSnap.forEach(d => {
      const drivers = d.data().drivers || [];
      if (drivers.some(isOld)) {
        const renombrados = drivers.map(v => isOld(v) ? nuevoEnSala : v);
        batch.update(d.ref, { drivers: renombrados.filter((v, i) => renombrados.indexOf(v) === i) });
        touched = true;
      }
    });

    // 4) tracks/{trackId} — points, carsUsed, sprintPoints, results (flat y por división)
    const tracksSnap = await getDocs(collection(db, 'championships', championshipId, 'tracks'));
    tracksSnap.forEach(t => {
      const track = t.data();
      const update = {};

      if (track.points) {
        const renamed = renameMapKeys(track.points);
        if (JSON.stringify(renamed) !== JSON.stringify(track.points)) update.points = renamed;
      }
      if (track.carsUsed) {
        const renamed = renameMapKeys(track.carsUsed);
        if (JSON.stringify(renamed) !== JSON.stringify(track.carsUsed)) update.carsUsed = renamed;
      }
      if (track.sprintPoints) {
        const renamed = renameMapKeys(track.sprintPoints);
        if (JSON.stringify(renamed) !== JSON.stringify(track.sprintPoints)) update.sprintPoints = renamed;
      }
      if (track.results?.divisions) {
        const renamedDivisions = Object.fromEntries(
          Object.entries(track.results.divisions).map(([divId, res]) => [divId, renameSessionResult(res)])
        );
        if (JSON.stringify(renamedDivisions) !== JSON.stringify(track.results.divisions)) {
          update.results = { ...track.results, divisions: renamedDivisions };
        }
      } else if (track.results) {
        const renamedResults = renameSessionResult(track.results);
        if (JSON.stringify(renamedResults) !== JSON.stringify(track.results)) {
          update.results = renamedResults;
        }
      }

      if (Object.keys(update).length > 0) {
        batch.update(t.ref, update);
        touched = true;
      }
    });

    // 5) claims — reporterName, accusedNames[]
    const claimsSnap = await getDocs(collection(db, 'championships', championshipId, 'claims'));
    claimsSnap.forEach(c => {
      const claim = c.data();
      const update = {};
      if (isOld(claim.reporterName)) update.reporterName = newKey;
      if (Array.isArray(claim.accusedNames) && claim.accusedNames.some(isOld)) {
        update.accusedNames = renameArrayEntries(claim.accusedNames);
      }
      if (Object.keys(update).length > 0) {
        batch.update(c.ref, update);
        touched = true;
      }
    });

    // 6) penalties — driverName
    const penaltiesSnap = await getDocs(collection(db, 'championships', championshipId, 'penalties'));
    penaltiesSnap.forEach(p => {
      if (isOld(p.data().driverName)) {
        batch.update(p.ref, { driverName: newKey });
        touched = true;
      }
    });

    if (touched) await batch.commit();
    return { renamed: touched };
  }

  /**
   * Guarda la declaración de autos de un piloto inscrito.
   *
   * Soporta las dos formas de inscripción:
   *   - Individual: `registrations[i].declaredCars`.
   *   - Equipo: el piloto vive en `registrations[i].drivers[j]`, y
   *     flattenRegistrations() le asigna el id sintético
   *     `${reg.id}_${gt7Id||psnId}` (ver carUsageCalculator.js). Escribir con
   *     ese id contra el array de nivel superior no encontraría nada y la
   *     declaración se perdía en silencio, así que aquí se resuelve el
   *     piloto dentro de drivers[].
   *
   * @param {string} championshipId
   * @param {string} registrationId - r.id de registrations[], o el id plano de un piloto de equipo
   * @param {string[]} declaredCars - Array de nombres de autos declarados
   */
  static async saveDeclaredCars(championshipId, registrationId, declaredCars) {
    const ref = doc(
      db, 'championships', championshipId,
      'declarations', declarationDocId(registrationId)
    );
    await setDoc(ref, {
      cars: declaredCars,
      updatedAt: new Date().toISOString(),
    });
    return { success: true };
  }

  /**
   * Respuestas de continuidad de una nueva edición: { [registrationId]: {status, updatedAt} }.
   * Viven en su propia subcolección (como `declarations`) para no abrir
   * `registrations` a escritura pública.
   */
  static async getContinuations(championshipId) {
    try {
      const snapshot = await getDocs(collection(db, 'championships', championshipId, 'continuations'));
      const map = {};
      snapshot.forEach(d => { map[d.id] = d.data(); });
      return map;
    } catch (error) {
      console.error('Error fetching continuations:', error);
      return {};
    }
  }

  /**
   * Guarda la respuesta de continuidad de un veterano ('confirmed' | 'declined')
   * y la relee del servidor para confirmar que quedó escrita.
   * @param {string} [by] - 'piloto' | 'admin'
   */
  static async setContinuation(championshipId, registrationId, status, by = 'piloto') {
    const ref = doc(db, 'championships', championshipId, 'continuations', declarationDocId(registrationId));
    await setDoc(ref, { status, by, updatedAt: new Date().toISOString() });
    const snap = await getDocFromServer(ref);
    if (!snap.exists() || snap.data().status !== status) throw new Error('No se pudo comprobar la respuesta guardada');
    return { success: true };
  }

  /** Borra la respuesta de un veterano (vuelve a «pendiente»). Solo admin. */
  static async clearContinuation(championshipId, registrationId) {
    await deleteDoc(doc(db, 'championships', championshipId, 'continuations', declarationDocId(registrationId)));
  }

  /**
   * Autos declarados de un piloto, leídos del servidor (sin caché): sirve
   * para comprobar que una declaración recién guardada quedó escrita.
   * @returns {Promise<string[]|null>} null si no hay documento
   */
  static async getDeclaration(championshipId, registrationId) {
    const snap = await getDocFromServer(doc(
      db, 'championships', championshipId,
      'declarations', declarationDocId(registrationId)
    ));
    return snap.exists() ? (snap.data().cars || []) : null;
  }

  /**
   * Declaraciones de autos de un campeonato.
   * @returns {Promise<Object>} { [docId]: string[] } — cruzar con
   *          declarationDocId(reg.id), o usar applyDeclarations().
   */
  static async getDeclarations(championshipId) {
    try {
      const snapshot = await getDocs(
        collection(db, 'championships', championshipId, 'declarations')
      );
      const map = {};
      snapshot.forEach(d => { map[d.id] = d.data().cars || []; });
      return map;
    } catch (error) {
      console.error('Error fetching declarations:', error);
      return {};
    }
  }

  // ========================================
  // FIREBASE STORAGE METHODS
  // ========================================

  /**
   * Subir una imagen a Firebase Storage
   * @param {File} file - Archivo de imagen
   * @param {string} path - Ruta en Storage (ej: "championships/champ123/banners/banner.jpg")
   * @returns {Promise<string>} URL de descarga de la imagen
   */
  /**
   * Sube una imagen nombrando el objeto por el hash de su contenido, de forma
   * que subir dos veces el mismo archivo reutiliza el objeto existente en vez
   * de crear una copia.
   *
   * El patrón anterior (`${Date.now()}_${nombre}`) garantizaba un nombre único
   * por subida, así que cada reintento —o cada organizador que sube el mismo
   * layout oficial— dejaba un duplicado byte a byte en el bucket. Con el hash
   * como nombre la operación es idempotente: mismo contenido, misma ruta.
   *
   * No sustituye a la limpieza de huérfanos (scripts/audit-storage-images.js):
   * evita duplicados, no imágenes que dejan de estar referenciadas.
   *
   * @param {File|Blob} file
   * @param {string} folder - Carpeta destino, sin barra final (ej: "tracks")
   * @param {string} [displayName] - Nombre legible a conservar en la ruta
   * @returns {Promise<{url: string, path: string, reused: boolean}>}
   */
  static async uploadImageDeduped(file, folder, displayName) {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    const hash = Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('')
      .slice(0, 16);

    // El nombre legible es solo para poder identificar el archivo desde la
    // consola de Firebase; quien determina la identidad del objeto es el hash.
    const safeName = String(displayName || file.name || 'imagen')
      .replace(/[^\w.\-]+/g, '_')
      .slice(-60);
    const path = `${folder.replace(/\/$/, '')}/${hash}_${safeName}`;

    const storageRef = ref(storage, path);
    try {
      const url = await getDownloadURL(storageRef);
      return { url, path, reused: true };
    } catch {
      // No existe todavía (o no se pudo leer): se sube.
    }
    const snapshot = await uploadBytes(storageRef, file);
    const url = await getDownloadURL(snapshot.ref);
    return { url, path, reused: false };
  }

  /**
   * Ruta del objeto en Storage a partir de su URL de descarga, o null si la
   * URL no es de este bucket (imágenes externas pegadas a mano).
   *
   * Cuidado con los paréntesis: encodeURIComponent no escapa ( ) . ! * ' ~, y
   * los nombres tipo "Captura de pantalla a la(s) 5.22.png" son habituales aquí.
   */
  static storagePathFromUrl(url) {
    const m = /firebasestorage\.googleapis\.com\/v0\/b\/[^/]+\/o\/([^?"'\s]+)/.exec(url || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  static async uploadImage(file, path) {
    try {
      const storageRef = ref(storage, path);
      const snapshot = await uploadBytes(storageRef, file);
      const downloadURL = await getDownloadURL(snapshot.ref);

      return downloadURL;
    } catch (error) {
      console.error("Error uploading image:", error);
      throw error;
    }
  }

  /**
   * Eliminar una imagen de Firebase Storage
   * @param {string} path - Ruta en Storage
   */
  static async deleteImage(path) {
    try {
      const storageRef = ref(storage, path);
      await deleteObject(storageRef);
      return { success: true };
    } catch (error) {
      console.error("Error deleting image:", error);
      throw error;
    }
  }

  /**
   * Obtener URL de una imagen desde Storage
   * @param {string} path - Ruta en Storage
   * @returns {Promise<string>} URL de descarga
   */
  static async getImageUrl(path) {
    try {
      const storageRef = ref(storage, path);
      const url = await getDownloadURL(storageRef);
      return url;
    } catch (error) {
      console.error("Error getting image URL:", error);
      throw error;
    }
  }

  // ══════════════════════════════════════════
  // Gestión de roles de usuario (admins / comisarios)
  // Fuente de verdad: Custom Claims del token (asignados por la Cloud
  // Function manage_user_role, Admin SDK). Colección userRoles = espejo de
  // solo lectura para la UI de /usersAdmin (doc id = email, ver
  // functions/main.py:_email_to_doc_id).
  // ══════════════════════════════════════════

  /**
   * Llama a la Cloud Function manage_user_role (requiere ser admin autenticado).
   * Reemplaza la escritura directa a Firestore: las rules ahora bloquean
   * escrituras de cliente a userRoles — solo el Admin SDK (esta función) puede.
   */
  static async _callManageUserRole(targetEmail, orgId, role, displayName = '') {
    if (!auth.currentUser) throw new Error('Debes iniciar sesión');
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch('/api/manage-user-role', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ targetEmail, orgId, role, displayName }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Error al gestionar el rol del usuario');
    }
    return data;
  }

  /** Asignar o actualizar el rol de un usuario en una organización:
   *  'organizador' | 'director_liga' | 'comisario' */
  static async setUserRole(email, orgId, role, displayName = '') {
    return FirebaseService._callManageUserRole(email, orgId, role, displayName);
  }

  /** Quitar el rol de un usuario en una organización (vuelve a ser usuario normal ahí) */
  static async removeUserRole(email, orgId) {
    return FirebaseService._callManageUserRole(email, orgId, null);
  }

  /** Obtener los comisarios de una organización (mirror de custom claims) */
  static async getComisarios(orgId) {
    try {
      const q = query(
        collection(db, 'memberships'),
        where('orgId', '==', orgId),
        where('role', '==', 'comisario')
      );
      const snap = await getDocs(q);
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error('Error getting comisarios:', error);
      return [];
    }
  }

  /** Obtener los directores de liga + organizador de una organización */
  static async getAdmins(orgId) {
    try {
      const q = query(
        collection(db, 'memberships'),
        where('orgId', '==', orgId),
        where('role', 'in', ['organizador', 'director_liga'])
      );
      const snap = await getDocs(q);
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error('Error getting admins:', error);
      return [];
    }
  }

  // ══════════════════════════════════════════
  // Organizaciones (Fase 1 — multi-tenant)
  // ══════════════════════════════════════════

  /** Obtener una organización por id (branding, reglamento, plan, etc.) */
  static async getOrganization(orgId, { lanzarSiFalla = false } = {}) {
    try {
      const snap = await getDoc(doc(db, 'organizations', orgId));
      return snap.exists() ? { id: snap.id, ...snap.data() } : null;
    } catch (error) {
      console.error('Error getting organization:', error);
      // OrganizationContext necesita distinguir «no existe» de «no se pudo leer»
      if (lanzarSiFalla) throw error;
      return null;
    }
  }

  /** Nombres de organizaciones por id, para la vista agregada de la raíz
   *  (etiquetar de qué organización es cada campeonato/evento). `where(in)`
   *  soporta hasta 30 ids — más que suficiente para el número de
   *  organizaciones esperado en el corto plazo. */
  static async getOrganizationNames(orgIds) {
    const uniqueIds = [...new Set(orgIds)].filter(Boolean).slice(0, 30);
    if (uniqueIds.length === 0) return {};
    try {
      const q = query(collection(db, 'organizations'), where('__name__', 'in', uniqueIds));
      const snap = await getDocs(q);
      const names = {};
      snap.docs.forEach(d => { names[d.id] = d.data().name || d.id; });
      return names;
    } catch (error) {
      console.error('Error getting organization names:', error);
      return {};
    }
  }

  /** Todas las organizaciones + su organizador (email), para el panel del
   *  Administrador de Plataforma (/organizacionesAdmin). El email del
   *  organizador sale de `memberships` (no de Firebase Auth — el cliente no
   *  tiene acceso al Admin SDK), que ya guarda el email en texto plano ahí. */
  static async getAllOrganizations() {
    try {
      const [orgsSnap, ownersSnap] = await Promise.all([
        getDocs(collection(db, 'organizations')),
        getDocs(query(collection(db, 'memberships'), where('role', '==', 'organizador'))),
      ]);
      const ownerEmailByOrgId = {};
      ownersSnap.docs.forEach(d => { ownerEmailByOrgId[d.data().orgId] = d.data().email; });
      return orgsSnap.docs
        .map(d => ({ id: d.id, ...d.data(), ownerEmail: ownerEmailByOrgId[d.id] || null }))
        .sort((a, b) => (b.createdAt?.seconds || 0) - (a.createdAt?.seconds || 0));
    } catch (error) {
      console.error('Error getting all organizations:', error);
      return [];
    }
  }

  /** Actualiza el branding (logo, colores) de una organización — llamado por
   *  el propio Organizador desde /organizacionAdmin. `firestore.rules` solo
   *  le permite tocar los campos `branding`/`reglamento`/`updatedAt` de su
   *  propia organización (nunca plan/billing/límites). */
  static async updateOrganizationBranding(orgId, branding) {
    await updateDoc(doc(db, 'organizations', orgId), {
      branding,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Límites por plan — ver functions/planLimits.json, fuente única
   *  compartida con functions/main.py. */
  static PLAN_LIMITS = PLAN_LIMITS_JSON;

  /** Otorga un lote de créditos a una organización y/o le cambia el plan —
   *  vía manual (comp de cortesía, o venta fuera de Paddle) desde
   *  /organizacionesAdmin. `firestore.rules` solo permite escribir
   *  `organizations/{orgId}` sin restricción de campos al Administrador de
   *  Plataforma, así que esto solo puede llamarse con esa sesión. `newPlan`
   *  es opcional; si se pasa, también actualiza `limits`/`aiEnabled` para
   *  que quede consistente con lo que aplicaría el webhook de Paddle para
   *  ese mismo plan.
   *
   *  Comprar un lote (creditsToAdd > 0, siempre el caso en este formulario)
   *  elimina el límite de pilotos permanentemente — igual que hace
   *  paddle_webhook con `creditsPurchased`/`limits.maxDrivers`. No aplica al
   *  crédito de prueba inicial del plan Free (ese se otorga en
   *  create_organization, no aquí). */
  static async grantChampionshipCredits(orgId, creditsToAdd, newPlan = null) {
    const purchasingCredits = creditsToAdd > 0;
    const orgRef = doc(db, 'organizations', orgId);

    // Transacción (no getDoc + updateDoc sueltos): esto puede correr casi al
    // mismo tiempo que paddle_webhook procesa una compra real de lote para
    // la misma org — sin transacción, un getDoc de este método podía leer
    // `creditsPurchased` como false justo antes de que el webhook lo pusiera
    // en true, y luego este updateDoc reescribía `limits` completo
    // reintroduciendo maxDrivers, deshaciendo silenciosamente la compra.
    await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(orgRef);
      const hadCreditsPurchased = purchasingCredits || Boolean(snap.data()?.creditsPurchased);

      const updates = {
        championshipCredits: increment(creditsToAdd),
        updatedAt: new Date().toISOString(),
      };
      if (purchasingCredits) updates.creditsPurchased = true;

      if (newPlan) {
        // Reemplaza el mapa `limits` completo — si esta compra (o alguna
        // anterior, leída dentro de esta misma transacción) ya eliminó el
        // tope de pilotos, se excluye maxDrivers directamente aquí en vez
        // de usar deleteField() sobre 'limits.maxDrivers' (Firestore no
        // permite mezclar un path anidado con su padre 'limits' en el
        // mismo update).
        updates.plan = newPlan;
        updates.aiEnabled = newPlan === 'pro_ia';
        const planLimits = { ...(FirebaseService.PLAN_LIMITS[newPlan] || FirebaseService.PLAN_LIMITS.free) };
        if (hadCreditsPurchased) delete planLimits.maxDrivers;
        updates.limits = planLimits;
      } else if (purchasingCredits) {
        // Sin cambio de plan: solo quitar el tope de pilotos del límite actual.
        updates['limits.maxDrivers'] = deleteField();
      }

      transaction.update(orgRef, updates);
    });
  }

  // ══════════════════════════════════════════
  // Equipamiento (catálogo GLOBAL, gestión exclusiva del Administrador de
  // Plataforma — ver firestore.rules)
  // ══════════════════════════════════════════

  /** Listar productos de equipamiento, ordenados por `order` */
  static async getEquipmentItems() {
    try {
      const q = query(collection(db, 'equipment'), orderBy('order', 'asc'));
      const snap = await getDocs(q);
      return snap.docs.map(d => ({ id: d.id, ...d.data() }));
    } catch (error) {
      console.error('Error getting equipment items:', error);
      return [];
    }
  }

  /** Crear un producto de equipamiento */
  static async createEquipmentItem(item, order) {
    try {
      const docRef = await addDoc(collection(db, 'equipment'), {
        ...item,
        order,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return { success: true, id: docRef.id };
    } catch (error) {
      console.error('Error creating equipment item:', error);
      return { success: false, error: error.message };
    }
  }

  /** Editar un producto de equipamiento existente */
  static async updateEquipmentItem(itemId, updates) {
    try {
      await updateDoc(doc(db, 'equipment', itemId), {
        ...updates,
        updatedAt: new Date().toISOString(),
      });
      return { success: true };
    } catch (error) {
      console.error('Error updating equipment item:', error);
      return { success: false, error: error.message };
    }
  }

  /** Eliminar un producto de equipamiento */
  static async deleteEquipmentItem(itemId) {
    try {
      await deleteDoc(doc(db, 'equipment', itemId));
      return { success: true };
    } catch (error) {
      console.error('Error deleting equipment item:', error);
      return { success: false, error: error.message };
    }
  }

  // ══════════════════════════════════════════
  // Alta de organización self-service (Fase 4)
  // ══════════════════════════════════════════

  /** Crear una organización nueva (plan Free) y asignarse 'organizador'.
   *  Requiere sesión iniciada. Ver functions/main.py: create_organization. */
  static async createOrganization(name, slug) {
    if (!auth.currentUser) throw new Error('Debes iniciar sesión');
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch('/api/create-organization', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ name, slug }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Error al crear la organización');
    }
    return data;
  }

  // ══════════════════════════════════════════
  // Sugerencia de resolución de reclamaciones (Gemini)
  // ══════════════════════════════════════════

  /** Pide a Gemini una sugerencia de resolución para un claim, analizando el
   *  video de evidencia (solo YouTube) — ver functions/main.py:
   *  suggest_claim_resolution. Requiere rol de comisario+ en la org del
   *  campeonato. Es una AYUDA, no un fallo automático. */
  static async suggestClaimResolution(championshipId, claimId) {
    if (!auth.currentUser) throw new Error('Debes iniciar sesión');
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch('/api/suggest-claim-resolution', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${idToken}`,
      },
      body: JSON.stringify({ championshipId, claimId }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'Error al pedir la sugerencia');
    }
    return data;
  }

  /**
   * Lee con IA las capturas de la pantalla de resultados de GT7 de una sala.
   * No guarda nada: devuelve las filas para que el admin las revise.
   * @param {string} championshipId
   * @param {Array<{mimeType: string, data: string}>} images - base64 sin prefijo
   * @returns {Promise<{ok: boolean, sala: string, filas: Array}>}
   */
  static async extractRaceResults(championshipId, images) {
    if (!auth.currentUser) throw new Error('Debes iniciar sesión');
    const idToken = await auth.currentUser.getIdToken();
    // En local no hay reescrituras de Hosting: se llama a la función directamente
    const url = typeof window !== 'undefined' && window.location.hostname === 'localhost'
      ? 'https://us-central1-imsa-bd5b6.cloudfunctions.net/extract_race_results'
      : '/api/extract-race-results';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${idToken}` },
      body: JSON.stringify({ championshipId, images }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || 'No se pudieron leer las capturas');
    }
    return data;
  }

  /** Recuerda qué piloto es un nombre leído en una captura (apodo, sustituto…). */
  static async saveCaptureAliases(championshipId, aliases) {
    const entradas = Object.entries(aliases || {});
    if (entradas.length === 0) return;
    await updateDoc(doc(db, 'championships', championshipId),
      Object.fromEntries(entradas.map(([k, v]) => [`aliasCapturas.${k}`, v])));
  }
}
