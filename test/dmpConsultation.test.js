import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTd03, parseTd03, buildTd31, parseTd31, dateParDefaut, STATUTS } from '../src/soap/dmpConsultation.js';
import { parseDmpTestExistence } from '../src/soap/dmp.js';
import { parseXml, find } from '../src/soap/xml.js';

const pro = {
  nationalId: '899700506928',
  profession: { code: '10', codeSystem: '1.2.250.1.71.1.2.7', displayName: 'Médecin' },
  specialite: null,
  secteurActivite: 'SA01',
  identifiantStructure: '10B0214185',
};
const dmp = { lpsId: '01.01.01.01', nom: 'LPS_ANS', version: '1.0', homologation: 'ANS-745952-tmp4', oidRacine: '1.3.6.1.4.1.48364', authnContextClassRef: 'AUTH_PRO_SANTE_CONNECT', authentificationMode: 'DIRECTE' };
const patient = { ins: '277076322082910', oid: '1.2.250.1.213.1.4.10' };

test('TD0.2 : statut d\'autorisation et médecin traitant (attentionLine)', () => {
  const rep = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><PRPA_IN201306UV02 xmlns="urn:hl7-org:v3">
    <acknowledgement typeCode="AA"/>
    <attentionLine><keyWordText code="AUTORISATION" codeSystem="1.2.250.1.213.4.1.2.6.1"/><value code="EXPIREE" codeSystem="1.2.250.1.213.4.1.2.6.2"/></attentionLine>
    <attentionLine><keyWordText code="STATUT_MT" codeSystem="1.2.250.1.213.4.1.2.6.3"/><value value="true"/></attentionLine>
    <controlActProcess><queryAck><queryResponseCode code="OK"/></queryAck></controlActProcess></PRPA_IN201306UV02></soap:Body></soap:Envelope>`;
  const r = parseDmpTestExistence(rep);
  assert.equal(r.autorisation, 'EXPIREE');
  assert.match(r.autorisationLibelle, /expirée/);
  assert.equal(r.medecinTraitant, true);
});

test('TD0.3 : setAuthorization AJOUT conforme à la requête de référence', () => {
  const xml = buildTd03({ pro, patient, dmp, action: 'AJOUT' });
  const doc = parseXml(xml);
  assert.equal(find(doc, 'action'), 'AJOUT');
  assert.match(xml, /<setAuthorization xmlns="urn:si-dmp-habilitations">\s*<action>AJOUT<\/action>/);
  assert.match(xml, /<Action mustUnderstand="true" xmlns="http:\/\/www.w3.org\/2005\/08\/addressing">urn:si-dmp-habilitations:HabilitationsEndPoint:setAuthorization<\/Action>/);
  assert.match(xml, /277076322082910\^\^\^&amp;1\.2\.250\.1\.213\.1\.4\.10&amp;ISO\^NH/);
  assert.match(xml, /<MessageID[^>]*>urn:uuid:[0-9a-f-]{36}<\/MessageID>/);

  assert.deepEqual(
    parseTd03('<S:Envelope xmlns:S="http://www.w3.org/2003/05/soap-envelope"><S:Body><ns2:setAuthorizationResponse xmlns:ns2="urn:si-dmp-habilitations"><output><status>DMPOk</status></output></ns2:setAuthorizationResponse></S:Body></S:Envelope>'),
    { status: 'DMPOk', context: '', ok: true }
  );
  const ko = parseTd03('<S:Envelope xmlns:S="http://www.w3.org/2003/05/soap-envelope"><S:Body><setAuthorizationResponse><output><status>DMPAccessDenied</status><context>refus</context></output></setAuthorizationResponse></S:Body></S:Envelope>');
  assert.equal(ko.ok, false);
  assert.equal(ko.context, 'refus');
});

test('TD3.1 : FindDocuments (patient, statuts, date d\'acte, type)', () => {
  const xml = buildTd31({ pro, patient, dmp, criteres: { depuis: '2024-11-27', archives: true, obsoletes: false, typeCode: '11488-4^^2.16.840.1.113883.6.1' } });
  parseXml(xml); // bien formé
  assert.match(xml, /urn:ihe:iti:2007:RegistryStoredQuery<\/Action>/);
  assert.match(xml, /id="urn:uuid:14d4debf-8f97-4251-9a74-a90016b0af0d"/);
  assert.match(xml, /returnType="LeafClass"/);
  assert.match(xml, /\$XDSDocumentEntryPatientId"><rim:ValueList><rim:Value>&apos;277076322082910\^\^\^&amp;1\.2\.250\.1\.213\.1\.4\.10&amp;ISO\^NH&apos;/);
  // Identifiant patient de la requête identique au resource-id du VIHF
  const resourceId = /resource-id"><saml2:AttributeValue[^>]*>([^<]+)</.exec(xml)[1];
  assert.equal(resourceId, '277076322082910^^^&amp;1.2.250.1.213.1.4.10&amp;ISO^NH');
  assert.ok(xml.includes(`&apos;${resourceId}&apos;`));
  assert.ok(xml.includes(STATUTS.APPROVED) && xml.includes(STATUTS.ARCHIVED) && !xml.includes(STATUTS.DEPRECATED));
  assert.match(xml, /ServiceStartTimeFrom"><rim:ValueList><rim:Value>20241127000000</);
  assert.match(xml, /TypeCode"><rim:ValueList><rim:Value>\(&apos;11488-4\^\^2\.16\.840\.1\.113883\.6\.1&apos;\)/);
  assert.equal(dateParDefaut(new Date('2026-04-16T10:00:00Z')), '2024-04-16'); // deux ans, jour pour jour
});

test('TD3.1 : lecture des métadonnées XDS (titre, type, auteur, états, document patient, tri)', () => {
  const eo = (id, titre, debut, statut, extra = '') => `<rim:ExtrinsicObject id="${id}" mimeType="text/xml" status="${statut}" objectType="urn:uuid:7edca82f-054d-47f2-a032-9b2a5b5186c1">
      <rim:Slot name="creationTime"><rim:ValueList><rim:Value>20251001083000</rim:Value></rim:ValueList></rim:Slot>
      <rim:Slot name="serviceStartTime"><rim:ValueList><rim:Value>${debut}</rim:Value></rim:ValueList></rim:Slot>
      <rim:Slot name="repositoryUniqueId"><rim:ValueList><rim:Value>1.2.250.1.213.1.1.1.1</rim:Value></rim:ValueList></rim:Slot>
      <rim:Slot name="size"><rim:ValueList><rim:Value>2048</rim:Value></rim:ValueList></rim:Slot>
      <rim:Name><rim:LocalizedString value="${titre}"/></rim:Name>
      <rim:Classification classificationScheme="urn:uuid:93606bcf-9494-43ec-9b4e-a7748d1a838d" classifiedObject="${id}" nodeRepresentation="">
        <rim:Slot name="authorPerson"><rim:ValueList><rim:Value>899700506928^DOC^JEAN^^^^^^&amp;1.2.250.1.71.4.2.1&amp;ISO^D^^^IDNPS</rim:Value></rim:ValueList></rim:Slot>
        <rim:Slot name="authorInstitution"><rim:ValueList><rim:Value>HOPITAL GENERIQUE^^^^^&amp;1.2.250.1.71.4.2.2&amp;ISO^IDNST^^^10B0214185</rim:Value></rim:ValueList></rim:Slot>
      </rim:Classification>
      <rim:Classification classificationScheme="urn:uuid:f0306f51-975f-434e-a61c-c59651d33983" classifiedObject="${id}" nodeRepresentation="11488-4">
        <rim:Slot name="codingScheme"><rim:ValueList><rim:Value>2.16.840.1.113883.6.1</rim:Value></rim:ValueList></rim:Slot>
        <rim:Name><rim:LocalizedString value="Compte rendu de consultation"/></rim:Name>
      </rim:Classification>
      ${extra}
      <rim:ExternalIdentifier identificationScheme="urn:uuid:2e82c1f6-a085-4c72-9da3-8640a32e42ab" value="1.2.3.4.${id}" registryObject="${id}"/>
    </rim:ExtrinsicObject>`;
  const conf = (code) => `<rim:Classification classificationScheme="urn:uuid:f4f85eac-e6cb-4883-b524-f2705394840f" nodeRepresentation="${code}"><rim:Name><rim:LocalizedString value="${code}"/></rim:Name></rim:Classification>`;
  const classe90 = '<rim:Classification classificationScheme="urn:uuid:41a5887f-8865-4c09-adf7-e362475b143a" nodeRepresentation="90"><rim:Name><rim:LocalizedString value="Expression du titulaire"/></rim:Name></rim:Classification>';
  const rep = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <query:AdhocQueryResponse xmlns:query="urn:oasis:names:tc:ebxml-regrep:xsd:query:3.0" xmlns:rim="urn:oasis:names:tc:ebxml-regrep:xsd:rim:3.0" status="urn:oasis:names:tc:ebxml-regrep:ResponseStatusType:Success">
      <rim:RegistryObjectList>
        ${eo('urn:uuid:a', 'Ancien CR', '20240105', STATUTS.APPROVED, conf('MASQUE_PS'))}
        ${eo('urn:uuid:b', 'Note du patient', '20250310120000', STATUTS.ARCHIVED, classe90)}
      </rim:RegistryObjectList>
    </query:AdhocQueryResponse></soap:Body></soap:Envelope>`;
  const r = parseTd31(rep);
  assert.equal(r.succes, true);
  assert.equal(r.documents.length, 2);
  const [recent, ancien] = r.documents;
  assert.equal(recent.titre, 'Note du patient'); // tri du plus récent au plus ancien
  assert.equal(recent.documentPatient, true);
  assert.deepEqual(recent.etats, ['archivé']);
  assert.deepEqual(ancien.etats, ['masqué aux professionnels']);
  assert.equal(ancien.type.code, '11488-4');
  assert.equal(ancien.type.libelle, 'Compte rendu de consultation');
  assert.equal(ancien.auteurs[0].personne, 'JEAN DOC');
  assert.equal(ancien.auteurs[0].structure, 'HOPITAL GENERIQUE');
  assert.equal(ancien.uniqueId, '1.2.3.4.urn:uuid:a');
  assert.equal(ancien.taille, 2048);
  assert.equal(ancien.creation.toISOString(), '2025-10-01T08:30:00.000Z');
});

test('TD3.1 : erreur XDS', () => {
  const rep = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <query:AdhocQueryResponse xmlns:query="urn:oasis:names:tc:ebxml-regrep:xsd:query:3.0" xmlns:rs="urn:oasis:names:tc:ebxml-regrep:xsd:rs:3.0" status="urn:oasis:names:tc:ebxml-regrep:ResponseStatusType:Failure">
      <rs:RegistryErrorList><rs:RegistryError errorCode="DMPAccessDenied" codeContext="Accès refusé" severity="urn:oasis:names:tc:ebxml-regrep:ErrorSeverityType:Error"/></rs:RegistryErrorList>
    </query:AdhocQueryResponse></soap:Body></soap:Envelope>`;
  const r = parseTd31(rep);
  assert.equal(r.succes, false);
  assert.deepEqual(r.erreurs, [{ code: 'DMPAccessDenied', contexte: 'Accès refusé', severite: 'Error' }]);
  assert.equal(r.documents.length, 0);
});
