"use client";
import { useEffect, useMemo, useState } from 'react';
import { FirebaseService } from '../../services/firebaseService';
import { applyPilotIdentities, buildGt7IdMap } from '../../utils/championshipUtils';
import { ampliarConInscripciones } from '../../utils/pilotIdentityApply';

/**
 * Nombre que se muestra de un piloto, con las fusiones de /pilotsAdmin.
 *
 * Los datos guardan el nombre que tenía al inscribirse o al cargar el
 * resultado. Pintarlo tal cual deja el nombre viejo cuando el piloto lo
 * cambia: toda lista pública debe pasar por aquí (o por driverGt7Map en la
 * página del campeonato). Solo para mostrar: al guardar va el original.
 *
 * @param {Object} [championship] - Añade los alias de sus inscripciones
 * @returns {(...nombres: string[]) => string} nombres del mismo piloto, por
 *          orden de preferencia → nombre a mostrar ('' si no hay ninguno)
 */
export default function useNombrePiloto(championship = null) {
    const [identidades, setIdentidades] = useState([]);
    useEffect(() => {
        let vivo = true;
        FirebaseService.getPilotIdentities().then(i => { if (vivo) setIdentidades(i); }).catch(() => {});
        return () => { vivo = false; };
    }, []);
    return useMemo(() => {
        // Primero las fusiones, ampliadas con las inscripciones igual que la clasificación
        const fusiones = ampliarConInscripciones(applyPilotIdentities({}, identidades), championship?.registrations);
        const mapa = buildGt7IdMap(championship ? [championship] : [], identidades);
        return (...nombres) => {
            const hay = nombres.filter(Boolean);
            return hay.map(n => fusiones[n]).find(Boolean) || hay.map(n => mapa[n]).find(Boolean) || hay[0] || '';
        };
    }, [championship, identidades]);
}
