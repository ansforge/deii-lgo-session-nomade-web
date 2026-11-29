import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildConsulterEPrescription, parseConsulterEPrescription, numeroPrescriptionValide, numeroAMValide, EPRESCRIPTION_ACTION } from '../src/soap/eprescription.js';
import { parseXml, find, text } from '../src/soap/xml.js';

const lps = { idam: 'TESTCNDA0000', idamR: '4', version: '1.00.00', instance: '0604c7d4-9252-499a-bf23-60dec4d2165a', nom: 'LPS GIE SV', samlIssuer: '1.2.250.1.241.1.1.356' };
const pro = { nationalId: '899700506928', identifiantFacturation: '009999992' };

test('ordonnance numérique : requête conforme à l’exemple (en-têtes, SAML, corps SE_CONSEPRESCR)', () => {
  const xml = buildConsulterEPrescription({ pro, numero: '0POCFICTIF00000001', lps, now: new Date('2026-11-29T12:00:00Z') });
  const doc = parseXml(xml);
  assert.equal(text(find(doc, 'Action')), EPRESCRIPTION_ACTION);
  assert.equal(EPRESCRIPTION_ACTION, 'urn:serviceaccueileprescription:1.2.1:consulterEPrescription');
  assert.equal(find(doc, 'ContexteBAM'), undefined, 'pas de ContexteBAM, comme dans l’exemple');
  const ctx = find(doc, 'ContexteLPS');
  assert.equal(ctx['@Version'], '01_00');
  assert.equal(text(find(ctx, 'Emetteur')), '899700506928');
  assert.equal(text(find(ctx, 'IDAM')), 'TESTCNDA0000');
  assert.equal(find(ctx, 'IDAM')['@R'], '4');
  assert.equal(text(find(ctx, 'Temps')), '2026-11-29T12:00:00.000Z');
  const assertion = find(doc, 'Assertion');
  assert.equal(text(find(assertion, 'Issuer')), '1.2.250.1.241.1.1.356');
  assert.equal(text(find(assertion, 'NameID')), '899700506928');
  assert.equal(find(assertion, 'Attribute')['@Name'], 'identifiantFacturation');
  assert.equal(text(find(find(assertion, 'Attribute'), 'AttributeValue')), '009999992', 'zéros conservés');
  const corps = find(doc, 'SE_CONSEPRESCR');
  assert.equal(text(find(corps, 'VersionNorme')), '04.00');
  assert.equal(text(find(find(corps, 'PRESCRIPTION'), 'Numero')), '0POCFICTIF00000001');
  const acteur = find(corps, 'ACTEURDESANTE');
  assert.equal(text(find(acteur, 'Identifiant')), '009999992');
  assert.equal(find(acteur, 'Identifiant')['@R'], 'AM');
  assert.equal(text(find(acteur, 'IdentifiantRPPS')), '99700506928', 'RPPS = identifiant national sans le 8');
  assert.match(xml, /xmlns:urn2="urn:ir:se_conseprescr"/);
  assert.match(xml, /xmlns:urn3="urn:ir:conseprescr"/);
});

test('ordonnance numérique : valeurs échappées, identifiants renouvelés, validations', () => {
  const a = buildConsulterEPrescription({ pro: { ...pro, identifiantFacturation: '<x>' }, numero: 'A&B', lps });
  assert.match(a, /<urn3:Numero>A&amp;B<\/urn3:Numero>/);
  assert.match(a, /&lt;x&gt;/);
  const b = buildConsulterEPrescription({ pro, numero: 'X1', lps });
  const id = (x) => /<add:MessageID>([^<]+)</.exec(x)[1];
  assert.notEqual(id(a), id(b));
  assert.ok(numeroPrescriptionValide('0POCFICTIF00000001'));
  assert.ok(!numeroPrescriptionValide('02ZAG 1N'));
  assert.ok(!numeroPrescriptionValide(''));
  assert.ok(numeroAMValide('009999992'));
  assert.ok(!numeroAMValide('2044576'));
  assert.ok(!numeroAMValide('00204457A'));
});

test('ordonnance numérique : lecture structurée d’une réponse réelle (SE_ARCONSEPRESCR)', () => {
  const xml = fs.readFileSync(new URL('./fixtures/eprescription-consultation.xml', import.meta.url), 'utf8');
  const r = parseConsulterEPrescription(xml);
  assert.equal(r.element, 'SE_ARCONSEPRESCR');
  assert.equal(r.numero, '0POCFICTIF00000001');
  assert.equal(r.horodatage, '2026-11-29T12:37:57.051+01:00');
  const p = r.prescription;
  assert.equal(p.type, 'PRODUITS_SANTE');
  assert.equal(p.consentement, true);
  assert.equal(p.urgence, false);
  assert.equal(p.lignes.length, 2);
  assert.deepEqual(
    p.lignes.map((l) => [l.numero, l.typeLibelle, l.libelle, l.code]),
    [['1', 'Médicament', 'DOLIPRANE 500MG CPR 100', 'CIP 3400955473350'],
     ['2', 'Dispositif médical', 'lit médical, lit + 135 kg, forfait de livraison du lit et accessoires', 'LPP 1215702']]
  );
  assert.match(p.lignes[0].posologie, /3 fois toutes les 24 heures/);
  assert.deepEqual(p.lignes[1].indicateurs, ['ALD']);
  assert.deepEqual(r.prescripteur, { rpps: '99700000001', specialite: '01', nom: 'MEDECIN', prenom: 'ALEX', am: '009999991' });
  // Patient : prénom et date de la prescription, nom, NIR et régime complétés par les délivrances
  assert.equal(r.patient.prenom, 'CAMILLE');
  assert.equal(r.patient.nom, 'FICTIF');
  assert.equal(r.patient.nir, '2800299999999 12');
  assert.equal(r.patient.regime, '01 / 349 / 9881');
  // Délivrances triées de la plus récente à la plus ancienne
  assert.deepEqual(r.executions.map((e) => e.date.slice(0, 10)), ['2025-06-30', '2024-01-29', '2022-05-09']);
  const recente = r.executions[0];
  assert.equal(recente.executant.am, '009999992');
  assert.equal(recente.executant.nom, 'PHARMACIEN-FICTIF');
  assert.deepEqual(recente.lignes.map((l) => [l.typeLibelle, l.libelle, l.quantite, l.dureeTraitement]),
    [['Médicament', 'DOLIPRANE 500MG CPR 100', '1', ''], ['Dispositif médical', 'Sofamed', '', '60']]);
  assert.deepEqual(recente.facture, { numero: '000000001', lot: '001', dateLot: '2022-05-09' });
  assert.equal(r.executions[1].facture.numero, '');
});

test('ordonnance numérique : lecture de la réponse (contenu aplati, CR, SOAP Fault)', () => {
  const ok = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <r:SE_CONSEPRESCR_REPONSE xmlns:r="urn:ir:se_conseprescr"><r:CR><r:CodeCR>00</r:CodeCR><r:LibelleCR>OK</r:LibelleCR></r:CR>
    <r:PRESCRIPTION><r:Numero>0POCFICTIF00000001</r:Numero><r:LIGNE><r:Libelle>Paracétamol</r:Libelle></r:LIGNE>
    <r:LIGNE><r:Libelle>Ibuprofène</r:Libelle></r:LIGNE></r:PRESCRIPTION></r:SE_CONSEPRESCR_REPONSE></soap:Body></soap:Envelope>`;
  const r = parseConsulterEPrescription(ok);
  assert.equal(r.element, 'SE_CONSEPRESCR_REPONSE');
  assert.equal(r.codeCR, '00');
  assert.equal(r.libelleCR, 'OK');
  assert.equal(r.numero, '0POCFICTIF00000001');
  assert.ok(r.lignes.some((l) => l.chemin === 'PRESCRIPTION/LIGNE[2]/Libelle' && l.valeur === 'Ibuprofène'));
  const fault = parseConsulterEPrescription(`<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><soap:Fault>
    <soap:Code><soap:Value>soap:Sender</soap:Value></soap:Code><soap:Reason><soap:Text xml:lang="fr">Prescription inconnue</soap:Text></soap:Reason>
    </soap:Fault></soap:Body></soap:Envelope>`);
  assert.equal(fault.fault.reason, 'Prescription inconnue');
  assert.equal(parseConsulterEPrescription('pas du XML').erreur, 'Réponse non SOAP');
});
