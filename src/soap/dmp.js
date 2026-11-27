import crypto from 'node:crypto';
import { esc, isoNow, hl7Now, parseXml, extractEnvelope, find, asArray, text, soapFault } from './xml.js';
import { OID_SECTEUR_ACTIVITE } from '../psc/professionnel.js';

export const DMP_TD02_ACTION = 'urn:hl7-org:v3:PRPA_IN201307UV02';

const xsString = (v) =>
  `<saml2:AttributeValue xmlns:xs="http://www.w3.org/2001/XMLSchema" xsi:type="xs:string">${esc(v)}</saml2:AttributeValue>`;
const attr = (name, inner) => `<saml2:Attribute Name="${name}">${inner}</saml2:Attribute>`;
const role = (r) =>
  `<saml2:AttributeValue><Role xmlns="urn:hl7-org:v3" code="${esc(r.code)}" codeSystem="${esc(r.codeSystem)}" displayName="${esc(r.displayName)}" xsi:type="CE"/></saml2:AttributeValue>`;

/** Assertion SAML VIHF 4.0 pour l'API DMP. */
export function vihfAssertion({ pro, patient, dmp, now = new Date() }) {
  const t = isoNow(now);
  const roles = [pro.profession, pro.specialite].filter(Boolean).map(role).join('');
  const secteur = pro.secteurActivite ? `${pro.secteurActivite}^${OID_SECTEUR_ACTIVITE}` : '';
  return `<saml2:Assertion xmlns:saml2="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ID="_${crypto.randomUUID()}" IssueInstant="${t}" Version="2.0">
<saml2:Issuer>${esc(dmp.lpsId)}</saml2:Issuer>
<saml2:Subject><saml2:NameID>${esc(pro.nationalId)}</saml2:NameID></saml2:Subject>
<saml2:AuthnStatement AuthnInstant="${t}"><saml2:AuthnContext><saml2:AuthnContextClassRef>${esc(dmp.authnContextClassRef)}</saml2:AuthnContextClassRef></saml2:AuthnContext></saml2:AuthnStatement>
<saml2:AttributeStatement>
${attr('Identifiant_Structure', xsString(pro.identifiantStructure))}
${attr('Secteur_Activite', xsString(secteur))}
${attr('urn:oasis:names:tc:xacml:2.0:subject:role', roles)}
${attr('VIHF_Version', xsString('4.0'))}
${attr('Authentification_mode', xsString(dmp.authentificationMode))}
${attr('urn:oasis:names:tc:xacml:2.0:resource:resource-id', xsString(`${patient.ins}^^^&${patient.oid}&ISO^NH`))}
${attr('Ressource_URN', xsString('urn:dmp'))}
${attr(
  'urn:oasis:names:tc:xspa:1.0:subject:purposeofuse',
  '<saml2:AttributeValue><PurposeOfUse xmlns="urn:hl7-org:v3" code="normal" codeSystem="1.2.250.1.213.1.1.4.248" codeSystemName="mode acces VIHF 2.0" displayName="Accès normal" xsi:type="CE"/></saml2:AttributeValue>'
)}
${attr('LPS_ID', xsString(dmp.lpsId))}
${attr('LPS_Nom', xsString(dmp.nom))}
${attr('LPS_Version', xsString(dmp.version))}
${attr('LPS_ID_HOMOLOGATION_DMP', xsString(dmp.homologation))}
</saml2:AttributeStatement>
</saml2:Assertion>`;
}

/**
 * TD0.2 — test d'existence du DMP (PRPA_IN201307UV02, reasonCode TEST_EXST).
 * @param {object} p.patient { ins (matricule 15 car.), oid }
 */
export function buildDmpTestExistence({ pro, patient, dmp, now = new Date() }) {
  const root = dmp.oidRacine;
  return `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" xmlns:urn="urn:hl7-org:v3">
  <soap:Header>
    <MessageID xmlns="http://www.w3.org/2005/08/addressing">urn:${crypto.randomUUID()}</MessageID>
    <To xmlns="http://www.w3.org/2005/08/addressing"/>
    <ReplyTo mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing"><Address>http://www.w3.org/2005/08/addressing/anonymous</Address></ReplyTo>
    <Action mustUnderstand="true" xmlns="http://www.w3.org/2005/08/addressing">${DMP_TD02_ACTION}</Action>
    <wsse:Security xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">
${vihfAssertion({ pro, patient, dmp, now })}
    </wsse:Security>
  </soap:Header>
  <soap:Body>
    <urn:PRPA_IN201307UV02 ITSVersion="XML_1.0" xmlns="urn:hl7-org:v3">
      <id root="${esc(root)}.1.1" extension="${crypto.randomUUID()}"/>
      <creationTime value="${hl7Now(now)}"/>
      <interactionId root="2.16.840.1.113883.1.6" extension="PRPA_IN201307UV02"/>
      <processingCode code="${esc(dmp.processingCode || 'D')}"/>
      <processingModeCode code="T"/>
      <acceptAckCode code="AL"/>
      <receiver typeCode="RCV"><device classCode="DEV" determinerCode="INSTANCE"><id root="1.2.250.1.213.4.1.1.1"/><softwareName>DMP</softwareName></device></receiver>
      <sender typeCode="SND"><device classCode="DEV" determinerCode="INSTANCE"><id root="${esc(root)}"/><softwareName>${esc(dmp.nom)}</softwareName></device></sender>
      <attentionLine xsi:nil="true" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>
      <urn:controlActProcess classCode="CACT" moodCode="EVN">
        <reasonCode code="TEST_EXST" codeSystem="1.2.250.1.213.1.1.4.11" displayName="Test d'existence de dossier"/>
        <queryByParameter>
          <queryId root="${esc(root)}.2" extension="${crypto.randomUUID()}"/>
          <statusCode code="new"/>
          <parameterList>
            <dataSource xsi:nil="true" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>
            <patientIdentifier>
              <value root="${esc(patient.oid)}" extension="${esc(patient.ins)}"/>
              <semanticsText>Patient.id</semanticsText>
            </patientIdentifier>
          </parameterList>
        </queryByParameter>
      </urn:controlActProcess>
    </urn:PRPA_IN201307UV02>
  </soap:Body>
</soap:Envelope>`;
}

/** Tous les éléments codés (attributs code / value / displayName) de la réponse, avec leur chemin. */
function elementsCodes(node, chemin = [], out = []) {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => elementsCodes(n, chemin, out));
    return out;
  }
  const code = node['@code'];
  const value = node['@value'];
  if (code !== undefined || node['@displayName'] !== undefined) {
    out.push({
      chemin: chemin.slice(-3).join(' › '),
      code: code ?? '',
      displayName: node['@displayName'] ?? '',
      value: value ?? '',
      codeSystem: node['@codeSystem'] ?? '',
    });
  }
  for (const [k, v] of Object.entries(node)) {
    if (!k.startsWith('@') && k !== '#text') elementsCodes(v, [...chemin, k], out);
  }
  return out;
}

/** Statut de l'autorisation d'accès du professionnel au DMP (EF_DMP04_01). */
export const AUTORISATIONS = {
  VALIDE: 'autorisation d\'accès valide',
  EXPIREE: 'autorisation d\'accès expirée : une nouvelle autorisation est nécessaire',
  NON_EXISTANTE: 'pas d\'autorisation d\'accès',
  INTERDITE: 'accès interdit par le patient',
};

const RESULTATS = {
  OK: 'Dossier trouvé',
  NF: 'Aucun dossier trouvé pour cet INS',
  AE: 'Erreur applicative',
  QE: 'Erreur dans la requête',
};

/** Analyse la réponse TD0.2 (PRPA_IN201306UV02). */
export function parseDmpTestExistence(body) {
  const envelope = extractEnvelope(body);
  if (!envelope) return { erreur: 'Réponse non SOAP' };
  const doc = parseXml(envelope);
  const fault = soapFault(doc);
  if (fault) return { fault };

  const ack = asArray(find(doc, 'acknowledgement'))[0] || {};
  const queryResponseCode = find(doc, 'queryResponseCode')?.['@code'] || '';
  const patient = find(doc, 'patient');
  const person = patient ? find(patient, 'patientPerson') || {} : {};
  const name = find(person, 'name') || {};

  // attentionLine (racine du message) : AUTORISATION (VALIDE, EXPIREE…) et STATUT_MT (médecin traitant DMP)
  const lignes = asArray(find(doc, 'attentionLine')).filter((l) => l && typeof l === 'object');
  const ligne = (code) => lignes.find((l) => find(l, 'keyWordText')?.['@code'] === code);
  const valeur = (l) => (l ? find(l, 'value') || {} : {});
  const autorisation = valeur(ligne('AUTORISATION'))['@code'] || '';
  const statutMT = valeur(ligne('STATUT_MT'))['@value'];

  return {
    autorisation,
    autorisationLibelle: AUTORISATIONS[autorisation] || autorisation,
    medecinTraitant: statutMT === undefined ? null : statutMT === 'true',
    // <acknowledgement typeCode="AA"> (attribut HL7 v3) ; repli sur un élément typeCode/@code
    acquittement: ack['@typeCode'] || find(ack, 'typeCode')?.['@code'] || '',
    details: asArray(find(ack, 'acknowledgementDetail')).map((d) => ({
      code: find(d, 'code')?.['@code'] || '',
      texte: text(find(d, 'text')),
    })),
    queryResponseCode,
    resultat: RESULTATS[queryResponseCode] || '',
    patient: patient
      ? {
          ids: asArray(find(patient, 'id')).map((i) => `${i['@extension'] || ''} (${i['@root'] || ''})`),
          statut: find(patient, 'statusCode')?.['@code'] || '',
          // family@qualifier : BR = nom de naissance, SP = nom d'usage
          nom: asArray(find(name, 'family'))
            .map((f) => {
              const q = typeof f === 'object' ? f['@qualifier'] : '';
              const libelle = { BR: 'naissance', SP: 'usage' }[q] || q;
              return libelle ? `${text(f)} (${libelle})` : text(f);
            })
            .join(' · '),
          prenoms: asArray(find(name, 'given')).map(text).join(' '),
          sexe: find(person, 'administrativeGenderCode')?.['@code'] || '',
          naissance: (find(person, 'birthTime')?.['@value'] || '').replace(/^(\d{4})(\d{2})(\d{2}).*$/, '$3/$2/$1'),
        }
      : null,
    codes: elementsCodes(find(doc, 'Body')),
  };
}
