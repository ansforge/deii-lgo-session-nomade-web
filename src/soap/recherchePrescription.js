import crypto from 'node:crypto';
import { esc, isoNow, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';

/**
 * Ordonnance numérique : recherche des prescriptions (WS_EP2, service « Rechercher des e-prescriptions »,
 * opération rechercherOrdonnanceNumerique 1.0.0, SE_RECHORDONUM, norme 07.00), via DESIR.
 * Références : SEL-MP-031, SEL-SFG-027 (RG_EP730 à RG_EP770), WSDL et XSD ServiceRechercherOrdonnanceNumerique_EXP_1.0.0.
 * Service destiné aux prescripteurs : la recherche se fait toujours avec le rôle « Prescripteur ».
 */
export const RECHERCHE_ACTION = 'urn:servicerechercherordonnancenumerique:1.0.0:rechercherOrdonnanceNumerique';
export const RECHERCHE_VERSION_NORME = '07.00';
/**
 * Services de recherche :
 * - « ordonum » : rechercherOrdonnanceNumerique 1.0.0 comme l'exemple GIE de 2024 (sans version de norme,
 *   spécialité ni rôle) ;
 * - « ordonum07 » (défaut) : le même service conforme à ORDONUM-MP-001 v01.00.00 : norme 07.00, spécialité,
 *   rôle « Prescripteur » ; avec PSC, l'assertion doit aussi porter gipProfessionCode (sinon ER-AMQZRE-54
 *   sur le rôle ; sans rôle, ER-AMQZRE-36) ;
 * - « eprescr » : rechercherEPrescription 1.2.1 du service d'accueil e-prescription (celui de
 *   consulterEPrescription), sans version de norme, spécialité ni rôle, comme l'exemple officiel du GIE.
 */
export const SERVICES_RECHERCHE = {
  ordonum: {
    libelle: 'rechercherOrdonnanceNumerique 1.0.0 (comme l’exemple GIE)',
    action: RECHERCHE_ACTION,
    nsSe: 'urn:ir:se_rechordonum', ns: 'urn:ir:rechordonum', racine: 'SE_RECHORDONUM',
    versionNorme: '', specialite: false,
  },
  ordonum07: {
    libelle: 'rechercherOrdonnanceNumerique 1.0.0, norme 07.00 (spécialité et rôle)',
    action: RECHERCHE_ACTION,
    nsSe: 'urn:ir:se_rechordonum', ns: 'urn:ir:rechordonum', racine: 'SE_RECHORDONUM',
    versionNorme: RECHERCHE_VERSION_NORME, specialite: true,
  },
  eprescr: {
    libelle: 'rechercherEPrescription 1.2.1 (service d’accueil)',
    action: 'urn:serviceaccueileprescription:1.2.1:rechercherEPrescription',
    nsSe: 'urn:ir:se_recheprescr', ns: 'urn:ir:recheprescr', racine: 'SE_RECHEPRESCR',
    versionNorme: '', specialite: false,
  },
};
/** Code profession pharmacien (TRE_G15). */
export const PROFESSION_PHARMACIEN = '21';
/**
 * La recherche est réservée aux prescripteurs (RG_EP750 : « la recherche se fait toujours en tant que
 * Prescripteur ») : elle est masquée pour un pharmacien, qui consulte l'ordonnance par son numéro.
 */
export const rechercheAutorisee = (pro) => pro?.profession?.code !== PROFESSION_PHARMACIEN;
export const SERVICE_RECHERCHE_DEFAUT = 'ordonum07';
export const actionRecherche = (service) => (SERVICES_RECHERCHE[service] || SERVICES_RECHERCHE[SERVICE_RECHERCHE_DEFAUT]).action;
/** Valeur du rôle (SEL-SFG-023, EF_EP405.05) : « Prescripteur », casse comprise. */
export const ROLE_PRESCRIPTEUR = 'Prescripteur';
export const TYPES_PRESCRIPTION = {
  PRODUITS_SANTE: 'Médicaments et dispositifs médicaux',
  BIO: 'Biologie médicale',
  KINE: 'Kinésithérapie',
  INFIRMIER: 'Actes infirmiers',
  PEDICURE: 'Pédicurie',
  ORTHOPHONISTE: 'Orthophonie',
  ORTHOPTISTE: 'Orthoptie',
};
export const SOUS_TYPES = { BZN: 'Bizone', MEX: "Médicaments d'exception", OSC: 'Ordonnance sécurisée' };
export const PERIODES = { prescription: 'Prescription', execution: 'Exécution', modification: 'Modification' };
/** Amplitude maximale d'une période (RG_EP740, valeur indicative de l'Assurance Maladie). */
export const AMPLITUDE_MAX_JOURS = 60;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const BALISES_PERIODE = {
  prescription: ['DatePrescriptionDebut', 'DatePrescriptionFin'],
  execution: ['DateExecutionDebut', 'DateExecutionFin'],
  modification: ['DateModificationDebut', 'DateModificationFin'],
};

/**
 * Contrôle des critères (RG_EP730 à RG_EP750). Retourne la liste des erreurs (vide si les critères sont valides).
 * @param {object} c { type, sousType, modePatient: 'nir' | 'ins', nirOD, nir, dateNai, rang, matriculeINS, dateNaiINS,
 *                     periode, debut, fin, numeroAM, specialite }
 */
export function controlerCriteres(c) {
  const erreurs = [];
  if (!TYPES_PRESCRIPTION[c.type]) erreurs.push('Type de prescription inconnu.');
  if (c.sousType && !SOUS_TYPES[c.sousType]) erreurs.push('Sous-type de prescription inconnu.');
  // Patient : NIR de l'ouvrant droit + date de naissance + rang, OU matricule INS (exclusifs)
  if (c.modePatient === 'ins') {
    if (!/^[0-9AB]{15}$/.test(c.matriculeINS || '')) erreurs.push('Matricule INS : 15 caractères (chiffres, A ou B).');
    if (c.dateNaiINS && !DATE.test(c.dateNaiINS)) erreurs.push('Date de naissance INS : AAAA-MM-JJ.');
  } else if (c.modePatient === 'nir') {
    if (!/^[0-9AB]{13}$/.test(c.nirOD || '')) erreurs.push("NIR de l'ouvrant droit : 13 caractères, sans clé.");
    if (c.nir && !/^[0-9AB]{13}$/.test(c.nir)) erreurs.push('NIR du bénéficiaire : 13 caractères, sans clé.');
    if (!DATE.test(c.dateNai || '')) erreurs.push('Date de naissance du patient : AAAA-MM-JJ.');
    if (!/^[1-9]$/.test(String(c.rang ?? ''))) erreurs.push('Rang de naissance : chiffre de 1 à 9.');
  } else {
    erreurs.push('Choisir un critère patient : NIR de l’ouvrant droit (avec date de naissance et rang) ou matricule INS.');
  }
  // Une seule période, 60 jours au plus
  if (c.periode) {
    if (!PERIODES[c.periode]) erreurs.push('Période inconnue.');
    else if (!DATE.test(c.debut || '') || !DATE.test(c.fin || '')) erreurs.push('Période : dates de début et de fin (AAAA-MM-JJ).');
    else {
      const jours = (Date.parse(c.fin) - Date.parse(c.debut)) / 86400000;
      if (jours < 0) erreurs.push('Période : la date de fin précède la date de début.');
      else if (jours > AMPLITUDE_MAX_JOURS) erreurs.push(`Période : ${AMPLITUDE_MAX_JOURS} jours au plus.`);
    }
  }
  if (!/^\d{9}$/.test(c.numeroAM || '')) erreurs.push('Numéro AM du prescripteur : 9 chiffres.');
  if (c.specialite && !/^\d{2}$/.test(c.specialite)) erreurs.push('Code spécialité du prescripteur : 2 chiffres (ex. 01).');
  if (c.service && !SERVICES_RECHERCHE[c.service]) erreurs.push('Service de recherche inconnu.');
  return erreurs;
}

/** Attribut SAML texte, omis si la valeur est vide (mêmes attributs que l'assertion INSi). */
const attribut = (nom, valeur) => (valeur ? `
          <saml2:Attribute Name="${nom}">
            <saml2:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${esc(valeur)}</saml2:AttributeValue>
          </saml2:Attribute>` : '');
const rpps = (nationalId) => (/^8\d{11}$/.test(nationalId || '') ? nationalId.slice(1) : nationalId || '');
const el = (nom, valeur) => (valeur === undefined || valeur === null || valeur === '' ? '' : `\n      <urn3:${nom}>${esc(valeur)}</urn3:${nom}>`);

/**
 * Requête rechercherOrdonnanceNumerique (balises dans l'ordre de la séquence XSD).
 * @param {object} p.pro      contexte professionnel : nationalId, codeSpecialiteAMO, secteurActivite. L'attribut
 *                            gipProfessionCode (code profession de la userinfo) n'est ajouté que si
 *                            criteres.gipProfessionCode est vrai : obligatoire avec PSC selon SEL-DT-023 et
 *                            ORDONUM-MP-001 § 10.2, mais sans effet constaté seul sur ER-AMQZRE-36.
 * @param {object} p.criteres critères contrôlés par controlerCriteres
 * @param {object} p.lps      contexte LPS (cfg.lps.insi)
 * @param {string} [p.role]   rôle du prescripteur. SEL-SFG-027 (RG_EP750) indique « Prescripteur », mais le serveur
 *                            de test rejette cette valeur (ER-AMQZ-54) ; la balise est facultative dans le XSD et
 *                            absente de l'exemple officiel : vide = balise non transmise.
 */
export function buildRechercherOrdonnances({ pro, criteres: c, lps, role = '', now = new Date() }) {
  const s = SERVICES_RECHERCHE[c.service] || SERVICES_RECHERCHE[SERVICE_RECHERCHE_DEFAUT];
  const t = isoNow(now);
  const [baliseDebut, baliseFin] = BALISES_PERIODE[c.periode] || [];
  const parNir = c.modePatient === 'nir';
  const parIns = c.modePatient === 'ins';
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:add="http://www.w3.org/2005/08/addressing" xmlns:urn1="urn:siram:lps:ctxlps" xmlns:oas="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:urn2="${s.nsSe}" xmlns:urn3="${s.ns}">
  <soap:Header>
    <!-- Pas de ContexteBAM : non utilisé par WS_EP2 (SEL-MP-031, § Assertions et contextes) -->
    <add:MessageID>${crypto.randomUUID()}</add:MessageID>
    <add:Action>${s.action}</add:Action>
    <urn1:ContexteLPS Version="01_00">
      <urn1:Id>${crypto.randomUUID()}</urn1:Id>
      <urn1:Temps>${t}</urn1:Temps>
      <urn1:Emetteur>${esc(pro.nationalId)}</urn1:Emetteur>
      <urn1:LPS>
        <urn1:IDAM R="${esc(lps.idamR)}">${esc(lps.idam)}</urn1:IDAM>
        <urn1:Version>${esc(lps.version)}</urn1:Version>
        <urn1:Instance>${esc(lps.instance)}</urn1:Instance>
        <urn1:Nom>${esc(lps.nom)}</urn1:Nom>
      </urn1:LPS>
    </urn1:ContexteLPS>
    <oas:Security>
      <saml2:Assertion xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion" ID="_${crypto.randomUUID()}" IssueInstant="${t}" Version="2.0">
        <saml2:Issuer>${esc(lps.samlIssuer)}</saml2:Issuer>
        <saml2:Subject>
          <saml2:NameID NameQualifier="PSC">${esc(pro.nationalId)}</saml2:NameID>
        </saml2:Subject>
        <saml2:AttributeStatement>
          <saml2:Attribute Name="identifiantFacturation">
            <saml2:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${esc(c.numeroAM)}</saml2:AttributeValue>
          </saml2:Attribute>${attribut('codeSpecialiteAMO', c.specialite || pro.codeSpecialiteAMO)}${attribut('secteurActivite', pro.secteurActivite)}${attribut('codeModeExercice', pro.codeModeExercice)}${c.gipProfessionCode ? attribut('gipProfessionCode', pro.profession?.code) : ''}
        </saml2:AttributeStatement>
      </saml2:Assertion>
    </oas:Security>
  </soap:Header>
  <soap:Body>
    <urn2:${s.racine}>${el('Horodatage', t)}${el('VersionNorme', s.versionNorme)}${el('TypePrescription', c.type)}${el('SousType', c.sousType)}${baliseDebut ? el(baliseDebut, c.debut) + el(baliseFin, c.fin) : ''}${parNir ? el('NumNIROD', c.nirOD) + el('NumNIR', c.nir) + el('DateNai', c.dateNai) + el('Rang', c.rang) : ''}${parIns ? el('MatriculeINS', c.matriculeINS) + el('DateNaiINS', c.dateNaiINS) : ''}
      <urn3:PRESCRIPTEUR>
        <urn3:Identifiant R="AM">${esc(c.numeroAM)}</urn3:Identifiant>
        <urn3:IdentifiantRPPS>${esc(rpps(pro.nationalId))}</urn3:IdentifiantRPPS>${s.specialite && c.specialite ? `
        <urn3:Specialite>${esc(c.specialite)}</urn3:Specialite>` : ''}${role ? `
        <urn3:Role>${esc(role)}</urn3:Role>` : ''}
      </urn3:PRESCRIPTEUR>
    </urn2:${s.racine}>
  </soap:Body>
</soap:Envelope>`;
}

/** Lecture de SE_ARRECHORDONUM : erreurs fonctionnelles et prescriptions trouvées (30 au plus). */
export function parseRechercherOrdonnances(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };
  const rep = find(doc, 'SE_ARRECHORDONUM') || find(doc, 'SE_ARRECHEPRESCR') || {};
  const champ = (n, k) => (n && typeof n === 'object' ? text(n[k]) : '');
  return {
    horodatage: champ(rep, 'Horodatage'),
    erreurs: asArray(rep.ERREUR).map((e) => ({ code: champ(e, 'Code'), severite: champ(e, 'Severite'), libelle: champ(e, 'Libelle') })),
    prescriptions: asArray(rep.ARRECHORDONUM || rep.ARRECHEPRESCR).map((a) => {
      const pr = a.PRESCRIPTION || {};
      const pa = a.PATIENT || {};
      return {
        numero: champ(pr, 'Numero'),
        type: champ(pr, 'Type'),
        sousType: champ(pr, 'SousType'),
        patient: {
          nir: champ(pa, 'NumNIR'),
          rang: champ(pa, 'Rang'),
          nirOD: champ(pa, 'NumNIROD'),
          dateNaissance: champ(pa, 'DateNai'),
          matriculeINS: champ(pa, 'MatriculeINS'),
          dateNaissanceINS: champ(pa, 'DateNaiINS'),
        },
      };
    }),
  };
}
