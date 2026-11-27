import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTd32, parseTd32, decouperMultipart, lireCda, sectionsVsm, syntheseParcours } from '../src/soap/dmpDocument.js';
import { parseXml, find } from '../src/soap/xml.js';

const pro = { nationalId: '899700506928', profession: { code: '10', codeSystem: '1.2.250.1.71.1.2.7', displayName: 'Médecin' }, secteurActivite: 'SA01', identifiantStructure: '10B0214185' };
const dmp = { lpsId: '01.01.01.01', nom: 'LPS_ANS', version: '1.0', homologation: 'X', authnContextClassRef: 'AUTH_PRO_SANTE_CONNECT', authentificationMode: 'DIRECTE' };
const patient = { ins: '277076322082910', oid: '1.2.250.1.213.1.4.10' };

const VSM = `<?xml version="1.0" encoding="UTF-8"?>
<ClinicalDocument xmlns="urn:hl7-org:v3">
  <code code="60591-5" codeSystem="2.16.840.1.113883.6.1"/>
  <title>Synthèse médicale</title>
  <effectiveTime value="20250612103000+0200"/>
  <author><assignedAuthor><assignedPerson><name><given>Jean</given><family>DOC</family></name></assignedPerson></assignedAuthor></author>
  <component><structuredBody>
    <component><section><code code="11450-4"/><title>Problèmes actifs</title>
      <text><list><item>Diabète de type 2</item><item>Hypertension <content>artérielle</content></item></list></text></section></component>
    <component><section><code code="10160-0"/><title>Traitements</title>
      <text><table><tbody><tr><td>Metformine</td><td>1000 mg</td></tr><tr><td>Ramipril</td><td>5 mg</td></tr></tbody></table></text></section></component>
    <component><section><code code="48765-2"/><title>Allergies</title><text><paragraph>Pénicilline</paragraph></text>
      <component><section><code code="1234-5"/><title>Détail</title><text>urticaire</text></section></component></section></component>
  </structuredBody></component>
</ClinicalDocument>`;

test('TD3.2 : RetrieveDocumentSet conforme à la requête de référence', () => {
  const xml = buildTd32({ pro, patient, dmp, repositoryUniqueId: '1.2.250.1.213.4.1.1.1.2', documentUniqueId: '1.2.250.1.999.1.1.7898.1.995657292' });
  const doc = parseXml(xml);
  assert.equal(find(doc, 'RepositoryUniqueId'), '1.2.250.1.213.4.1.1.1.2');
  assert.equal(find(doc, 'DocumentUniqueId'), '1.2.250.1.999.1.1.7898.1.995657292');
  assert.match(xml, /<RetrieveDocumentSetRequest xmlns="urn:ihe:iti:xds-b:2007">/);
  assert.match(xml, />urn:ihe:iti:2007:RetrieveDocumentSet<\/Action>/);
  assert.match(xml, /277076322082910\^\^\^&amp;1\.2\.250\.1\.213\.1\.4\.10&amp;ISO\^NH/);
});

function reponseMtom(document) {
  const b = 'uuid:abc-123';
  const soap = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <RetrieveDocumentSetResponse xmlns="urn:ihe:iti:xds-b:2007">
      <ns2:RegistryResponse xmlns:ns2="urn:oasis:names:tc:ebxml-regrep:xsd:rs:3.0" status="urn:oasis:names:tc:ebxml-regrep:ResponseStatusType:Success"/>
      <DocumentResponse><RepositoryUniqueId>1.2.250.1.213.4.1.1.1.2</RepositoryUniqueId><DocumentUniqueId>1.2.3</DocumentUniqueId><mimeType>text/xml</mimeType>
        <Document><xop:Include xmlns:xop="http://www.w3.org/2004/08/xop/include" href="cid:doc1%40dmp.fr"/></Document></DocumentResponse>
    </RetrieveDocumentSetResponse></soap:Body></soap:Envelope>`;
  const body = Buffer.concat([
    Buffer.from(`--${b}\r\nContent-Type: application/xop+xml; charset=UTF-8; type="application/soap+xml"\r\nContent-ID: <root.message@cxf.apache.org>\r\n\r\n${soap}\r\n`),
    Buffer.from(`--${b}\r\nContent-Type: text/xml\r\nContent-Transfer-Encoding: binary\r\nContent-ID: <doc1@dmp.fr>\r\n\r\n`),
    Buffer.from(document, 'utf8'),
    Buffer.from(`\r\n--${b}--\r\n`),
  ]);
  return { contentType: `multipart/related; type="application/xop+xml"; boundary="${b}"; start="<root.message@cxf.apache.org>"`, buffer: body, body: body.toString('utf8') };
}

test('TD3.2 : réponse MTOM, document en pièce jointe (cid encodé)', () => {
  const rep = reponseMtom(VSM);
  assert.equal(decouperMultipart(rep.buffer, rep.contentType).length, 2);
  const r = parseTd32(rep);
  assert.equal(r.succes, true);
  assert.equal(r.documents.length, 1);
  assert.equal(r.documents[0].mimeType, 'text/xml');
  assert.equal(r.documents[0].contenu.toString('utf8'), VSM); // accents préservés (lecture binaire)
});

test('TD3.2 : document en base64 dans le XML', () => {
  const soap = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><RetrieveDocumentSetResponse xmlns="urn:ihe:iti:xds-b:2007">
    <RegistryResponse status="urn:oasis:names:tc:ebxml-regrep:ResponseStatusType:Success"/>
    <DocumentResponse><DocumentUniqueId>1.2.3</DocumentUniqueId><mimeType>text/xml</mimeType><Document>${Buffer.from(VSM).toString('base64')}</Document></DocumentResponse>
    </RetrieveDocumentSetResponse></soap:Body></soap:Envelope>`;
  const r = parseTd32({ contentType: 'application/soap+xml', body: soap, buffer: Buffer.from(soap) });
  assert.equal(r.documents[0].contenu.toString('utf8'), VSM);
});

test('CDA : sections du VSM et texte narratif (listes, tableaux, sous-sections)', () => {
  const cda = lireCda(VSM);
  assert.equal(cda.titre, 'Synthèse médicale');
  assert.equal(cda.auteur, 'Jean DOC');
  assert.equal(cda.date, '20250612103000+0200');
  const s = sectionsVsm(cda);
  assert.deepEqual(s.map((x) => x.code), ['11450-4', '10160-0', '48765-2']);
  assert.deepEqual(s[0].lignes, ['Diabète de type 2', 'Hypertension artérielle']);
  assert.deepEqual(s[1].lignes, ['Metformine | 1000 mg', 'Ramipril | 5 mg']);
  assert.deepEqual(s[2].lignes, ['Pénicilline']);
  assert.equal(cda.sections[2].sousSections[0].lignes[0], 'urticaire');
  assert.equal(lireCda('<autre/>'), null);
});

test('Synthèse du parcours (secours) : regroupements par type, spécialité, structure', () => {
  const d = (titre, type, specialite, structure, date, patient = false) => ({
    titre, type: { code: type, libelle: type }, auteurs: [{ personne: 'X', specialite, structure }],
    debutActe: new Date(date), creation: new Date(date), documentPatient: patient,
  });
  const s = syntheseParcours([
    d('CR 3', 'CR de consultation', 'Cardiologie', 'CHU A', '2025-06-01'),
    d('Bio', 'CR de biologie', 'Biologie', 'Labo B', '2025-03-01'),
    d('CR 1', 'CR de consultation', 'Cardiologie', 'CHU A', '2024-01-01'),
    d('Note', 'Note patient', '', '', '2023-05-01', true),
  ]);
  assert.equal(s.total, 4);
  assert.deepEqual(s.parType[0], { libelle: 'CR de consultation', nombre: 2, dernier: new Date('2025-06-01') });
  assert.equal(s.parSpecialite[0].libelle, 'Cardiologie');
  assert.equal(s.parSpecialite.length, 2); // spécialité vide ignorée
  assert.equal(s.documentsPatient, 1);
  assert.equal(s.premier.toISOString().slice(0, 10), '2023-05-01');
});
