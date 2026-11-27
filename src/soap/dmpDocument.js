import crypto from 'node:crypto';
import { XMLParser } from 'fast-xml-parser';
import { esc, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';
import { vihfAssertion } from './dmp.js';

/**
 * TD3.2 (IHE ITI-43 RetrieveDocumentSet) : récupération d'un document du DMP, réponse MTOM.
 * Lecture du CDA R2 (sections et texte narratif) pour la synthèse médicale (VSM), et synthèse
 * de secours à partir des métadonnées TD3.1 quand le DMP ne contient pas de VSM.
 */

export const TD32_ACTION = 'urn:ihe:iti:2007:RetrieveDocumentSet';

/** Requête TD3.2, sur le modèle de la requête de référence. */
export function buildTd32({ pro, patient, dmp, repositoryUniqueId, documentUniqueId, now = new Date() }) {
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
  <soap:Header>
    <MessageID xmlns="http://www.w3.org/2005/08/addressing">urn:uuid:${crypto.randomUUID()}</MessageID>
    <To xmlns="http://www.w3.org/2005/08/addressing"/>
    <ReplyTo mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing"><Address>http://www.w3.org/2005/08/addressing/anonymous</Address></ReplyTo>
    <Action mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing">${TD32_ACTION}</Action>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
${vihfAssertion({ pro, patient, dmp, now })}
    </wsse:Security>
  </soap:Header>
  <soap:Body>
    <RetrieveDocumentSetRequest xmlns="urn:ihe:iti:xds-b:2007">
      <DocumentRequest>
        <RepositoryUniqueId>${esc(repositoryUniqueId)}</RepositoryUniqueId>
        <DocumentUniqueId>${esc(documentUniqueId)}</DocumentUniqueId>
      </DocumentRequest>
    </RetrieveDocumentSetRequest>
  </soap:Body>
</soap:Envelope>`;
}

// ---------------------------------------------------------------------------------------------
// MTOM / multipart
// ---------------------------------------------------------------------------------------------

/** Découpe un corps multipart/related en parties { entetes, contentId, corps (Buffer) }. */
export function decouperMultipart(buffer, contentType) {
  const m = /boundary="?([^";]+)"?/i.exec(contentType || '');
  if (!m) return null;
  const delim = Buffer.from(`--${m[1]}`);
  const parties = [];
  let pos = buffer.indexOf(delim);
  while (pos !== -1) {
    const debut = pos + delim.length;
    if (buffer.subarray(debut, debut + 2).toString() === '--') break; // fin du multipart
    const fin = buffer.indexOf(delim, debut);
    if (fin === -1) break;
    let partie = buffer.subarray(debut, fin);
    if (partie.subarray(0, 2).toString() === '\r\n') partie = partie.subarray(2);
    const sep = partie.indexOf('\r\n\r\n');
    const entetesTexte = sep === -1 ? '' : partie.subarray(0, sep).toString('latin1');
    let corps = sep === -1 ? partie : partie.subarray(sep + 4);
    if (corps.subarray(-2).toString() === '\r\n') corps = corps.subarray(0, -2);
    const entetes = Object.fromEntries(
      entetesTexte.split('\r\n').filter(Boolean).map((l) => {
        const i = l.indexOf(':');
        return [l.slice(0, i).trim().toLowerCase(), l.slice(i + 1).trim()];
      })
    );
    parties.push({ entetes, contentId: (entetes['content-id'] || '').replace(/^<|>$/g, ''), corps });
    pos = fin;
  }
  return parties;
}

/**
 * Réponse TD3.2 : statut, erreurs et documents { documentUniqueId, mimeType, contenu (Buffer) }.
 * Le document est soit une pièce jointe MTOM (xop:Include href="cid:…"), soit en base64 dans le XML.
 */
export function parseTd32(reponse) {
  const parties = /multipart\//i.test(reponse.contentType) ? decouperMultipart(reponse.buffer, reponse.contentType) : null;
  const soapTexte = parties?.length
    ? (parties.find((p) => /xml/i.test(p.entetes['content-type'] || '')) || parties[0]).corps.toString('utf8')
    : reponse.body;
  const envelope = extractEnvelope(soapTexte);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };

  const registre = find(doc, 'RegistryResponse') || {};
  const statut = (registre['@status'] || '').split(':').pop();
  const erreurs = asArray(find(registre, 'RegistryError')).map((e) => ({
    code: e['@errorCode'],
    contexte: e['@codeContext'],
    severite: (e['@severity'] || '').split(':').pop(),
  }));
  const documents = asArray(find(doc, 'DocumentResponse')).map((d) => {
    const elt = d.Document;
    let contenu = null;
    const include = elt && typeof elt === 'object' ? find(elt, 'Include') : null;
    if (include?.['@href']) {
      const cid = decodeURIComponent(include['@href'].replace(/^cid:/, ''));
      contenu = parties?.find((p) => p.contentId === cid || decodeURIComponent(p.contentId) === cid)?.corps || null;
    } else if (elt) {
      contenu = Buffer.from(text(elt).replace(/\s+/g, ''), 'base64');
    }
    return {
      repositoryUniqueId: text(d.RepositoryUniqueId),
      documentUniqueId: text(d.DocumentUniqueId),
      mimeType: text(d.mimeType),
      contenu,
    };
  });
  return { statut, succes: statut === 'Success', erreurs, documents };
}

// ---------------------------------------------------------------------------------------------
// CDA R2 : sections et texte narratif
// ---------------------------------------------------------------------------------------------

/** Sections du VSM mises en avant (codes LOINC), dans l'ordre d'affichage. */
export const SECTIONS_VSM = {
  '11450-4': 'Pathologies, problèmes en cours',
  '11348-0': 'Antécédents médicaux',
  '47519-4': 'Antécédents chirurgicaux',
  '10160-0': 'Traitements',
  '48765-2': 'Allergies et intolérances',
  '10157-6': 'Antécédents familiaux',
  '29762-2': 'Habitus, mode de vie',
};

const parserOrdonne = new XMLParser({
  preserveOrder: true,
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: false,
});

const nomNoeud = (n) => Object.keys(n).find((k) => k !== ':@');
const enfants = (n) => n[nomNoeud(n)] || [];
const attrs = (n) => n[':@'] || {};

/** Texte narratif CDA -> lignes (paragraphes, éléments de liste, lignes de tableau). */
function narratif(noeuds) {
  const lignes = [];
  let courante = '';
  const pousser = () => {
    const t = courante.replace(/\s+/g, ' ').trim();
    if (t) lignes.push(t);
    courante = '';
  };
  const parcourir = (liste) => {
    for (const n of liste) {
      const nom = nomNoeud(n);
      if (nom === '#text') {
        courante += n['#text'];
      } else if (['paragraph', 'item', 'tr', 'caption', 'list', 'table', 'thead', 'tbody'].includes(nom)) {
        pousser();
        parcourir(enfants(n));
        pousser();
      } else if (nom === 'br') {
        pousser();
      } else if (nom === 'td' || nom === 'th') {
        if (courante.trim()) courante += ' | ';
        parcourir(enfants(n));
      } else {
        parcourir(enfants(n));
      }
    }
  };
  parcourir(noeuds);
  pousser();
  return lignes;
}

/** Lit un document CDA R2 : titre, date, auteur, sections { code, titre, lignes, sousSections }. */
export function lireCda(xml) {
  const arbre = parserOrdonne.parse(xml);
  const premier = (liste, nom) => liste.find((n) => nomNoeud(n) === nom);
  const tous = (liste, nom) => liste.filter((n) => nomNoeud(n) === nom);
  const texteDe = (liste) => narratif(liste).join(' ');

  const racine = premier(arbre, 'ClinicalDocument');
  if (!racine) return null;
  const cd = enfants(racine);
  const auteur = premier(cd, 'author');
  const personne = auteur ? premier(enfants(premier(enfants(auteur), 'assignedAuthor') || {}), 'assignedPerson') : null;
  const nomAuteur = personne ? premier(enfants(personne), 'name') : null;
  const partieNom = (nom) => (nomAuteur ? texteDe(enfants(premier(enfants(nomAuteur), nom) || { x: [] })) : '');

  const lireSection = (s) => {
    const e = enfants(s);
    const code = attrs(premier(e, 'code') || {})['@code'] || '';
    const titre = texteDe(enfants(premier(e, 'title') || { x: [] }));
    const texteNoeud = premier(e, 'text');
    const sousSections = tous(e, 'component')
      .map((c) => premier(enfants(c), 'section'))
      .filter(Boolean)
      .map(lireSection);
    return { code, titre: titre || SECTIONS_VSM[code] || code, connue: Boolean(SECTIONS_VSM[code]), lignes: texteNoeud ? narratif(enfants(texteNoeud)) : [], sousSections };
  };

  const corps = premier(cd, 'component');
  const structure = corps ? premier(enfants(corps), 'structuredBody') : null;
  const sections = structure
    ? tous(enfants(structure), 'component').map((c) => premier(enfants(c), 'section')).filter(Boolean).map(lireSection)
    : [];
  return {
    titre: texteDe(enfants(premier(cd, 'title') || { x: [] })),
    date: attrs(premier(cd, 'effectiveTime') || {})['@value'] || '',
    auteur: [partieNom('given'), partieNom('family')].filter(Boolean).join(' '),
    sections,
    nonStructure: !structure,
  };
}

/** Sections VSM connues, à plat (y compris sous-sections), dans l'ordre de SECTIONS_VSM. */
export function sectionsVsm(cda) {
  const aplat = [];
  const parcourir = (liste) => liste.forEach((s) => { aplat.push(s); parcourir(s.sousSections); });
  parcourir(cda?.sections || []);
  return Object.keys(SECTIONS_VSM)
    .map((code) => aplat.find((s) => s.code === code))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------------------------
// Option A (secours) : synthèse du parcours de soins à partir des métadonnées TD3.1
// ---------------------------------------------------------------------------------------------

/** Regroupe les documents par type et par spécialité/structure, avec les plus récents. */
export function syntheseParcours(documents) {
  const groupes = (cle) => {
    const m = new Map();
    for (const d of documents) {
      for (const k of cle(d)) {
        if (!k) continue;
        const g = m.get(k) || { libelle: k, nombre: 0, dernier: null };
        g.nombre++;
        const date = d.debutActe || d.creation;
        if (date && (!g.dernier || date > g.dernier)) g.dernier = date;
        m.set(k, g);
      }
    }
    return [...m.values()].sort((a, b) => b.nombre - a.nombre || (b.dernier || 0) - (a.dernier || 0));
  };
  return {
    total: documents.length,
    parType: groupes((d) => [d.type?.libelle || d.type?.code || d.classe?.libelle]),
    parSpecialite: groupes((d) => d.auteurs.map((a) => a.specialite)),
    parStructure: groupes((d) => d.auteurs.map((a) => a.structure)),
    documentsPatient: documents.filter((d) => d.documentPatient).length,
    recents: documents.slice(0, 8),
    premier: documents.length ? documents[documents.length - 1].debutActe || documents[documents.length - 1].creation : null,
  };
}
