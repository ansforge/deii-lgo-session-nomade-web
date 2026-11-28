#!/usr/bin/env node
'use strict';
/**
 * Client lourd en mode console : vérifie le protocole de bout en bout sans interface graphique.
 *   node console.js [--serveur http://localhost:3000] [--mode nomade] [--garder]
 * Connexion par le navigateur, état de la session, INSi avec le patient par défaut, test d'existence
 * DMP avec l'INS obtenu, puis le client quitte la session sur ce poste (sauf --garder).
 */
const os = require('node:os');
const { connecter } = require('./src/protocole');

const arg = (nom, defaut) => {
  const i = process.argv.indexOf(nom);
  return i > 0 ? process.argv[i + 1] : defaut;
};
const serveur = arg('--serveur', process.env.LPS_SERVEUR || 'http://localhost:3000');
const mode = arg('--mode', '');
const garder = process.argv.includes('--garder');
const log = (msg) => console.log(`[${new Date().toLocaleTimeString('fr-FR')}] ${msg}`);

(async () => {
  log(`Serveur : ${serveur}`);
  const session = await connecter({ serveur, mode, libelle: `${os.hostname()} (console)`, journal: log });

  const etat = await session.etat();
  const u = etat.utilisateur;
  log(`Connecté : ${[u.prenom, u.nom].filter(Boolean).join(' ') || u.login} · mode ${etat.mode} · statut ${etat.statut}`);
  if (etat.postes) log(`Postes de la session nomade : ${etat.postes.map((p) => p.libelle + (p.ceposte ? ' (ce poste)' : '')).join(' · ')}`);

  if (etat.mode === 'horsPsc') {
    try {
      await session.insi({});
    } catch (e) {
      log(`INSi refusé comme attendu hors PSC (HTTP ${e.status}) : ${e.message}`);
    }
  } else if (etat.lieuRequis) {
    log("Lieu d'exercice à choisir dans le navigateur : INSi et DMP non testés.");
  } else {
    const patient = etat.patientParDefaut || {};
    const insi = await session.insi(patient);
    const ind = insi.resultat?.individus?.[0];
    log(`INSi (${insi.dureeMs} ms, HTTP ${insi.http}) : ${insi.resultat ? `CR ${insi.resultat.codeCR} ${insi.resultat.libelleCR}` : insi.erreur}`);
    const ins = ind?.ins?.matricule || patient.ins;
    const oid = ind?.ins?.oid || patient.oid;
    if (ins) {
      const dmp = await session.dmp({ ins, oid });
      const r = dmp.resultat;
      log(`DMP TD0.2 (${dmp.dureeMs} ms, HTTP ${dmp.http}) : ${r ? `${r.queryResponseCode} ${r.resultat} · autorisation ${r.autorisationLibelle || '—'}` : dmp.erreur}`);
    }
  }

  if (garder) {
    log('Session gardée (--garder) : le poste reste dans la session nomade.');
  } else {
    await session.quitter();
    log('Le client a quitté la session sur ce poste.');
  }
})().catch((e) => {
  console.error(`Échec : ${e.message}`);
  process.exitCode = 1;
});
