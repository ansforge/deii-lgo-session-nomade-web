import crypto from 'node:crypto';
import { esc, isoNow, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';

/**
 * API PSC ordonnance numérique (e-prescription), via DESIR (Ameli) : consultation d'une prescription
 * par son numéro (SE_CONSEPRESCR, service d'accueil e-prescription 1.2.1, norme 04.00).
 * Même point d'accès DESIR qu'INSi (route /send/desir du proxy) ; DESIR aiguille selon l'action SOAP.
 */
export const EPRESCRIPTION_ACTION = 'urn:serviceaccueileprescription:1.2.1:consulterEPrescription';
export const EPRESCRIPTION_VERSION_NORME = '04.00';

/** Numéro de prescription : caractères alphanumériques (ex. 02ZAG1NL1J5AS7ANFH). */
export const numeroPrescriptionValide = (n) => /^[A-Z0-9]{1,40}$/.test(n || '');

/** Numéro AM (identifiant de facturation Assurance Maladie, saisi par le professionnel) : 9 chiffres. */
export const numeroAMValide = (n) => /^\d{9}$/.test(n || '');

/** RPPS (11 chiffres) depuis l'identifiant national PSC (8 + RPPS) ; sinon l'identifiant tel quel. */
const rpps = (nationalId) => (/^8\d{11}$/.test(nationalId || '') ? nationalId.slice(1) : nationalId || '');

/**
 * Requête consulterEPrescription.
 * @param {object} p
 * @param {object} p.pro     contexte professionnel : nationalId (userinfo PSC) et identifiantFacturation
 *                           (numéro AM saisi par le professionnel, absent de la userinfo)
 * @param {string} p.numero  numéro de la prescription
 * @param {object} p.lps     contexte LPS (cfg.lps.insi : IDAM, version, instance, nom, émetteur SAML)
 */
export function buildConsulterEPrescription({ pro, numero, lps, now = new Date() }) {
  const t = isoNow(now);
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:add="http://www.w3.org/2005/08/addressing" xmlns:urn1="urn:siram:lps:ctxlps" xmlns:oas="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:urn2="urn:ir:se_conseprescr" xmlns:urn3="urn:ir:conseprescr">
  <soap:Header>
    <add:MessageID>${crypto.randomUUID()}</add:MessageID>
    <add:Action>${EPRESCRIPTION_ACTION}</add:Action>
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
            <saml2:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="xs:string">${esc(pro.identifiantFacturation)}</saml2:AttributeValue>
          </saml2:Attribute>
        </saml2:AttributeStatement>
      </saml2:Assertion>
    </oas:Security>
  </soap:Header>
  <soap:Body>
    <urn2:SE_CONSEPRESCR>
      <urn3:VersionNorme>${EPRESCRIPTION_VERSION_NORME}</urn3:VersionNorme>
      <urn3:PRESCRIPTION>
        <urn3:Numero>${esc(numero)}</urn3:Numero>
      </urn3:PRESCRIPTION>
      <urn3:ACTEURDESANTE>
        <urn3:Identifiant R="AM">${esc(pro.identifiantFacturation)}</urn3:Identifiant>
        <urn3:IdentifiantRPPS>${esc(rpps(pro.nationalId))}</urn3:IdentifiantRPPS>
      </urn3:ACTEURDESANTE>
    </urn2:SE_CONSEPRESCR>
  </soap:Body>
</soap:Envelope>`;
}

/**
 * Aplatis un nœud en lignes « chemin : valeur » (affichage générique de la réponse, dont le contenu
 * détaillé dépend de la prescription : médicaments, actes, prescripteur, patient…).
 */
export function aplatir(node, chemin = '', lignes = [], max = 300) {
  if (lignes.length >= max || node === undefined || node === null) return lignes;
  if (typeof node !== 'object') {
    if (String(node).trim()) lignes.push({ chemin, valeur: String(node) });
    return lignes;
  }
  if (Array.isArray(node)) {
    node.forEach((n, i) => aplatir(n, `${chemin}[${i + 1}]`, lignes, max));
    return lignes;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === '#text') {
      if (String(v).trim()) lignes.push({ chemin, valeur: String(v) });
    } else if (k.startsWith('@')) {
      if (!k.startsWith('@xmlns')) lignes.push({ chemin: `${chemin}/${k}`, valeur: String(v) });
    } else {
      aplatir(v, chemin ? `${chemin}/${k}` : k, lignes, max);
    }
  }
  return lignes;
}

// --- Lecture structurée de SE_ARCONSEPRESCR (INFOPRESCRIPTION, INFOEXECUTION*)

/** Valeur texte d'un enfant direct (sans descendre dans les sous-éléments). */
const champ = (node, nom) => (node && typeof node === 'object' ? text(node[nom]) : '');
const booleen = (v) => (v === 'true' ? true : v === 'false' ? false : null);

/** Types de lignes (prescription et exécution). */
export const TYPES_LIGNE = {
  LIGMEDICAMENTEUX: 'Médicament',
  LIGDISPOSITIFMEDICAL: 'Dispositif médical',
  LIGACTE: 'Acte',
  LIGBIOLOGIE: 'Biologie',
};

/** Ligne de prescription : libellé et code selon le type (CIP ou code LPP), indicateurs. */
function lignePrescription(type, l) {
  return {
    type,
    typeLibelle: TYPES_LIGNE[type] || type,
    numero: champ(l, 'NumLigne'),
    libelle: champ(l, 'Specialite') || champ(l, 'LibelleLPPLibre') || champ(l, 'Libelle') || champ(l, 'Molecules'),
    code: champ(l, 'CIP') ? `CIP ${champ(l, 'CIP')}` : champ(l, 'CodeLPP') ? `LPP ${champ(l, 'CodeLPP')}` : '',
    posologie: champ(l, 'Posologie'),
    renouvellements: champ(l, 'NbRenouv'),
    indicateurs: [
      ['ALD', 'EstEnRapportALD'], ['accident', 'EstEnRapportAccident'], ['prévention', 'EstEnRapportPrev'],
      ['non remboursable', 'EstNonRemb'], ['non substituable', 'EstNonSub'], ['hors AMM', 'EstHorsAMM'],
      ['antibiotique', 'TrtAntiBio'], ['RTU', 'RTU'],
    ].filter(([, k]) => champ(l, k) === 'true').map(([libelle]) => libelle),
  };
}

/** Lignes d'un conteneur (CONTENUPRESCRIPTION ou LIGEXECUTION) : un élément LIG* par type. */
function lignesDe(conteneur, fabrique) {
  const lignes = [];
  for (const [k, v] of Object.entries(conteneur || {})) {
    if (k.startsWith('LIG')) asArray(v).forEach((l) => lignes.push(fabrique(k, l)));
  }
  return lignes;
}

const professionnel = (p) =>
  p && typeof p === 'object'
    ? { rpps: champ(p, 'IdentifiantRPPS'), specialite: champ(p, 'Specialite'), nom: champ(p, 'Nom'), prenom: champ(p, 'Prenom'), am: champ(p, 'Identifiant') }
    : null;

function execution(ie) {
  const ex = ie.EXECUTION || {};
  const facture = ex.FACTURE || {};
  const env = facture.FACTUREENVELOPPETECHNIQUE || {};
  const pat = ie.PATIENT || {};
  return {
    date: champ(ex, 'Date'),
    lignes: asArray(ex.LIGEXECUTION).flatMap((le) =>
      lignesDe(le, (type, l) => ({
        type,
        typeLibelle: TYPES_LIGNE[type] || type,
        id: champ(l, 'Id'),
        libelle: champ(l, 'Molecules') || champ(l, 'LibelleMarque') || champ(l, 'Specialite'),
        code: champ(l, 'CIP') ? `CIP ${champ(l, 'CIP')}` : champ(l, 'CodeLPP') ? `LPP ${champ(l, 'CodeLPP')}` : '',
        quantite: champ(l, 'NbreCond'),
        acquisition: champ(l, 'CodeAcquisition'),
        dureeTraitement: champ(l, 'DureeTraitement'),
        renouvellement: booleen(champ(le, 'Renouvellement')),
      }))
    ),
    facture: { numero: champ(facture, 'Numero'), lot: champ(env, 'NumeroLot'), dateLot: champ(env, 'DateCreationLot') },
    executant: professionnel(ie.EXECUTANT),
    patient: {
      nom: champ(pat, 'Nom'),
      nomUsage: champ(pat, 'NomUsage'),
      prenom: champ(pat, 'Prenom'),
      dateNaissance: champ(pat, 'DateNai'),
      nir: champ(pat, 'NumNIROD') ? `${champ(pat, 'NumNIROD')} ${champ(pat, 'CleNIROD')}`.trim() : '',
      rang: champ(pat, 'Rang'),
      regime: [champ(pat, 'GrandRegime'), champ(pat, 'CodeOrganisme'), champ(pat, 'CodeCentre')].filter(Boolean).join(' / '),
    },
  };
}

/**
 * Lecture de la réponse : SOAP Fault ; sinon prescription, prescripteur, patient et délivrances
 * (les plus récentes d'abord), plus le contenu aplati pour le détail.
 */
export function parseConsulterEPrescription(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };
  const corps = find(doc, 'Body') || {};
  const cr = find(corps, 'CR');
  const [element, contenu] = Object.entries(corps).find(([k]) => !k.startsWith('@')) || ['', {}];
  const info = contenu.INFOPRESCRIPTION || {};
  const presc = info.PRESCRIPTION || {};
  const executions = asArray(contenu.INFOEXECUTION).map(execution).sort((a, b) => (b.date > a.date ? 1 : b.date < a.date ? -1 : 0));
  // Identité du patient : la prescription n'en porte qu'une partie (prénom, date) ; les délivrances la complètent
  const patientPresc = info.PATIENT || {};
  const patientExec = executions.find((e) => e.patient.nom)?.patient || {};
  return {
    element,
    horodatage: champ(contenu, 'Horodatage'),
    codeCR: cr ? text(find(cr, 'CodeCR')) : '',
    libelleCR: cr ? text(find(cr, 'LibelleCR')) : '',
    numero: champ(presc, 'Numero') || text(find(contenu, 'Numero')),
    prescription: info.PRESCRIPTION
      ? {
          versionNorme: champ(info, 'VersionNorme'),
          date: champ(presc, 'Date'),
          type: champ(presc, 'Type'),
          nbLignes: champ(presc, 'NbLignes'),
          consentement: booleen(champ(presc, 'Consentement')),
          domicile: booleen(champ(presc, 'Domicile')),
          urgence: booleen(champ(presc, 'Urgence')),
          militaire: booleen(champ(presc, 'Militaire')),
          lignes: lignesDe(presc.CONTENUPRESCRIPTION, lignePrescription),
        }
      : null,
    prescripteur: professionnel(info.PRESCRIPTEUR),
    patient: {
      nom: patientExec.nom || champ(patientPresc, 'Nom'),
      nomUsage: patientExec.nomUsage || '',
      prenom: champ(patientPresc, 'Prenom') || patientExec.prenom || '',
      dateNaissance: champ(patientPresc, 'DateNai') || patientExec.dateNaissance || '',
      nir: patientExec.nir || '',
      regime: patientExec.regime || '',
    },
    executions,
    lignes: aplatir(contenu),
    erreurs: asArray(find(corps, 'Erreur')).map((e) => (typeof e === 'object' ? text(find(e, 'Libelle')) || JSON.stringify(e) : String(e))),
  };
}
