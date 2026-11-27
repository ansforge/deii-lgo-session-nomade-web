import crypto from 'node:crypto';
import { esc, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';
import { vihfAssertion } from './dmp.js';

/**
 * Consultation du DMP (SEL-MP-037 DMPi v2.10, §3.2.3 et §3.5.1) :
 *  - TD0.3 setAuthorization : ajout de l'autorisation d'accès en consultation (DMP_0.3a) ;
 *  - TD3.1 IHE ITI-18 Registry Stored Query FindDocuments : recherche de documents (DMP_3.1a).
 */

export const TD31_ACTION = 'urn:ihe:iti:2007:RegistryStoredQuery';
const FIND_DOCUMENTS = 'urn:uuid:14d4debf-8f97-4251-9a74-a90016b0af0d';

export const STATUTS = {
  APPROVED: 'urn:oasis:names:tc:ebxml-regrep:StatusType:Approved',
  ARCHIVED: 'urn:asip:ci-sis:2010:StatusType:Archived',
  DEPRECATED: 'urn:oasis:names:tc:ebxml-regrep:StatusType:Deprecated',
};

/** En-tête SOAP 1.2 commun : WS-Addressing + VIHF. */
function enveloppe({ action, pro, patient, dmp, now, corps }) {
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope">
  <soap:Header>
    <MessageID xmlns="http://www.w3.org/2005/08/addressing">urn:uuid:${crypto.randomUUID()}</MessageID>
    <To xmlns="http://www.w3.org/2005/08/addressing"/>
    <ReplyTo mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing"><Address>http://www.w3.org/2005/08/addressing/anonymous</Address></ReplyTo>
    <Action mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing">${esc(action)}</Action>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
${vihfAssertion({ pro, patient, dmp, now })}
    </wsse:Security>
  </soap:Header>
  <soap:Body>
${corps}
  </soap:Body>
</soap:Envelope>`;
}

// ---------------------------------------------------------------------------------------------
// TD0.3 : mise à jour de l'autorisation d'accès (web-service propriétaire DMP, habilitations.wsdl)
// ---------------------------------------------------------------------------------------------

/**
 * Espace de noms et action SOAP de setAuthorization (habilitations.wsdl), d'après une requête TD0.3
 * qui fonctionne ; surchargeables par cfg.lps.dmp.td03.{namespace, soapAction}.
 */
export function td03Parametres(dmp) {
  const t = dmp.td03 || {};
  return {
    namespace: t.namespace || 'urn:si-dmp-habilitations',
    soapAction: t.soapAction || 'urn:si-dmp-habilitations:HabilitationsEndPoint:setAuthorization',
  };
}

/** TD0.3 : action AJOUT (DMP_0.3a) ou SUPPRESSION (DMP_0.3b). */
export function buildTd03({ pro, patient, dmp, action = 'AJOUT', now = new Date() }) {
  const p = td03Parametres(dmp);
  // Espace de noms par défaut : setAuthorization et action sont tous deux dans urn:si-dmp-habilitations
  const corps = `    <setAuthorization xmlns="${esc(p.namespace)}">
      <action>${esc(action)}</action>
    </setAuthorization>`;
  return enveloppe({ action: p.soapAction, pro, patient, dmp, now, corps });
}

/** Réponse TD0.3 : status DMPOk en cas de succès, sinon code et message d'erreur. */
export function parseTd03(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };
  const status = text(find(doc, 'status'));
  return { status, context: text(find(doc, 'context')), ok: status === 'DMPOk' };
}

// ---------------------------------------------------------------------------------------------
// TD3.1 : recherche de documents (IHE ITI-18 Registry Stored Query, FindDocuments)
// ---------------------------------------------------------------------------------------------

/** Horodatage XDS (UTC) : AAAAMMJJhhmmss. */
const dtmXds = (d) => d.toISOString().replace(/[-:T]/g, '').slice(0, 14);

/** Date « au plus deux ans avant aujourd'hui, jour pour jour » (RG_3030), au format AAAA-MM-JJ. */
export function dateParDefaut(now = new Date()) {
  const d = new Date(now);
  d.setUTCFullYear(d.getUTCFullYear() - 2);
  return d.toISOString().slice(0, 10);
}

/**
 * @param {object} criteres { depuis: 'AAAA-MM-JJ' (début d'acte au plus tôt), archives: bool,
 *                            obsoletes: bool, typeCode: 'code^^OID' facultatif }
 */
export function buildTd31({ pro, patient, dmp, criteres = {}, now = new Date() }) {
  const statuts = [STATUTS.APPROVED];
  if (criteres.archives) statuts.push(STATUTS.ARCHIVED);
  if (criteres.obsoletes) statuts.push(STATUTS.DEPRECATED);
  const slot = (nom, valeur) =>
    `        <rim:Slot name="${nom}"><rim:ValueList><rim:Value>${esc(valeur)}</rim:Value></rim:ValueList></rim:Slot>`;
  const slots = [
    // Même forme que le resource-id du VIHF (type d'identifiant NH), sinon XDSPatientIdDoesNotMatch
    slot('$XDSDocumentEntryPatientId', `'${patient.ins}^^^&${patient.oid}&ISO^NH'`),
    slot('$XDSDocumentEntryStatus', `(${statuts.map((s) => `'${s}'`).join(',')})`),
  ];
  if (criteres.depuis) slots.push(slot('$XDSDocumentEntryServiceStartTimeFrom', dtmXds(new Date(`${criteres.depuis}T00:00:00Z`))));
  if (criteres.typeCode) slots.push(slot('$XDSDocumentEntryTypeCode', `('${criteres.typeCode}')`));

  const corps = `    <query:AdhocQueryRequest xmlns:query="urn:oasis:names:tc:ebxml-regrep:xsd:query:3.0" xmlns:rim="urn:oasis:names:tc:ebxml-regrep:xsd:rim:3.0">
      <query:ResponseOption returnComposedObjects="true" returnType="LeafClass"/>
      <rim:AdhocQuery id="${FIND_DOCUMENTS}">
${slots.join('\n')}
      </rim:AdhocQuery>
    </query:AdhocQueryRequest>`;
  return enveloppe({ action: TD31_ACTION, pro, patient, dmp, now, corps });
}

// Schémas de classification et d'identifiants XDS (IHE ITI TF-3)
const SCHEMAS = {
  classCode: 'urn:uuid:41a5887f-8865-4c09-adf7-e362475b143a',
  typeCode: 'urn:uuid:f0306f51-975f-434e-a61c-c59651d33983',
  confidentialityCode: 'urn:uuid:f4f85eac-e6cb-4883-b524-f2705394840f',
  formatCode: 'urn:uuid:a09d5840-386c-46f2-b5ad-9c3699a4309d',
  healthcareFacilityTypeCode: 'urn:uuid:f33fb8ac-18af-42cc-ae0e-ed0b0bdb91e1',
  practiceSettingCode: 'urn:uuid:cccf5598-8b07-4b77-a05e-ae952c785ead',
  author: 'urn:uuid:93606bcf-9494-43ec-9b4e-a7748d1a838d',
  uniqueId: 'urn:uuid:2e82c1f6-a085-4c72-9da3-8640a32e42ab',
  patientId: 'urn:uuid:58a6f841-87b3-4a3e-92fd-a8ffeff98427',
};

// États à signaler (EX_3.1-1080) : confidentialityCode de la nomenclature 1.2.250.1.213.1.1.4.13
const ETATS_CONFIDENTIALITE = {
  MASQUE_PS: 'masqué aux professionnels',
  INVISIBLE_PATIENT: 'non visible par le patient',
  INVISIBLE_REPRESENTANTS_LEGAUX: 'non visible par les représentants légaux',
};

const nom = (o) => find(o?.Name || {}, 'LocalizedString')?.['@value'] || '';
const slots = (o) =>
  Object.fromEntries(asArray(o?.Slot).map((s) => [s['@name'], asArray(find(s, 'Value')).map(text)]));

/** Date XDS UTC (AAAAMMJJ[hhmm[ss]]) -> Date. */
export function dateXds(v) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})?(\d{2})?(\d{2})?/.exec(v || '');
  if (!m) return null;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)));
}

/** XCN (auteur) : id^nom^prénom^… -> « Prénom NOM » ; XON (structure) : nom^…^id -> nom. */
const personne = (xcn) => {
  const c = (xcn || '').split('^');
  return [c[2], c[1]].filter(Boolean).join(' ') || c[0] || '';
};
const structure = (xon) => (xon || '').split('^')[0];

/** Réponse TD3.1 : statut, erreurs, documents (métadonnées XDS). */
export function parseTd31(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };

  const reponse = find(doc, 'AdhocQueryResponse') || {};
  const statut = reponse['@status'] || '';
  const erreurs = asArray(find(reponse, 'RegistryError')).map((e) => ({
    code: e['@errorCode'],
    contexte: e['@codeContext'],
    severite: (e['@severity'] || '').split(':').pop(),
  }));

  const documents = asArray(find(find(reponse, 'RegistryObjectList') || {}, 'ExtrinsicObject')).map((eo) => {
    const s = slots(eo);
    const classif = asArray(eo.Classification);
    const parSchema = (schema) => classif.filter((c) => c['@classificationScheme'] === schema);
    const code = (c) => (c ? { code: c['@nodeRepresentation'], libelle: nom(c), systeme: slots(c).codingScheme?.[0] || '' } : null);
    const ext = asArray(eo.ExternalIdentifier);
    const extId = (schema) => ext.find((x) => x['@identificationScheme'] === schema)?.['@value'] || '';
    const auteurs = parSchema(SCHEMAS.author).map((a) => {
      const sa = slots(a);
      return {
        personne: personne(sa.authorPerson?.[0]),
        structure: structure(sa.authorInstitution?.[0]),
        role: (sa.authorRole?.[0] || '').split('^')[0],
        // authorSpecialty : code^libellé^OID -> libellé (sinon code)
        specialite: (() => {
          const c = (sa.authorSpecialty?.[0] || '').split('^');
          return c[1] || c[0] || '';
        })(),
      };
    });
    const confidentialite = parSchema(SCHEMAS.confidentialityCode).map(code);
    const statutDoc = eo['@status'] || '';
    const classe = code(parSchema(SCHEMAS.classCode)[0]);
    const type = code(parSchema(SCHEMAS.typeCode)[0]);
    const etats = confidentialite.map((c) => ETATS_CONFIDENTIALITE[c.code]).filter(Boolean);
    if (statutDoc === STATUTS.ARCHIVED) etats.push('archivé');
    if (statutDoc === STATUTS.DEPRECATED) etats.push('ancienne version obsolète');

    return {
      entryUUID: eo['@id'] || '',
      uniqueId: extId(SCHEMAS.uniqueId),
      repositoryUniqueId: s.repositoryUniqueId?.[0] || '',
      titre: nom(eo),
      mimeType: eo['@mimeType'] || '',
      statut: statutDoc,
      classe,
      type,
      format: code(parSchema(SCHEMAS.formatCode)[0]),
      confidentialite,
      etats,
      // Document produit par le patient (EX_3.1-1040) : classCode 90 ou typeCode DOCPAT*
      documentPatient: classe?.code === '90' || /^DOCPAT/.test(type?.code || ''),
      auteurs,
      creation: dateXds(s.creationTime?.[0]),
      debutActe: dateXds(s.serviceStartTime?.[0]),
      finActe: dateXds(s.serviceStopTime?.[0]),
      taille: s.size?.[0] ? Number(s.size[0]) : null,
    };
  });
  // Plus récents d'abord (date de début d'acte, sinon de création)
  documents.sort((a, b) => (b.debutActe || b.creation || 0) - (a.debutActe || a.creation || 0));
  return { statut: statut.split(':').pop(), succes: statut.endsWith(':Success'), erreurs, documents };
}
