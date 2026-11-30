import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRechercherOrdonnances, parseRechercherOrdonnances, controlerCriteres, RECHERCHE_ACTION, actionRecherche, rechercheAutorisee } from '../src/soap/recherchePrescription.js';
import { parseXml, find, text } from '../src/soap/xml.js';

const lps = { idam: 'TESTCNDA0000', idamR: '4', version: '1.00.00', instance: 'inst-1', nom: 'LPS GIE SV', samlIssuer: '1.2.250.1.241.1.1.356' };
const pro = { nationalId: '899700506928' };
const parNir = {
  type: 'PRODUITS_SANTE', sousType: '', modePatient: 'nir', nirOD: '1760163220758', nir: '', dateNai: '1976-01-01', rang: '1',
  matriculeINS: '', dateNaiINS: '', periode: 'prescription', debut: '2022-05-01', fin: '2022-05-10', numeroAM: '002044576', specialite: '01', service: 'ordonum07',
};

test('recherche : requête SE_RECHORDONUM conforme au XSD (ordre, norme 07.00, prescripteur, SAML)', () => {
  const xml = buildRechercherOrdonnances({ pro, criteres: parNir, lps, now: new Date('2026-11-29T12:00:00Z') });
  const doc = parseXml(xml);
  assert.equal(text(find(doc, 'Action')), RECHERCHE_ACTION);
  assert.equal(RECHERCHE_ACTION, 'urn:servicerechercherordonnancenumerique:1.0.0:rechercherOrdonnanceNumerique');
  const corps = find(doc, 'SE_RECHORDONUM');
  // Ordre des balises de la séquence XSD
  assert.deepEqual(Object.keys(corps).filter((k) => !k.startsWith('@')),
    ['Horodatage', 'VersionNorme', 'TypePrescription', 'DatePrescriptionDebut', 'DatePrescriptionFin', 'NumNIROD', 'DateNai', 'Rang', 'PRESCRIPTEUR']);
  assert.equal(text(corps.VersionNorme), '07.00');
  assert.equal(text(corps.Horodatage), '2026-11-29T12:00:00.000Z');
  const p = corps.PRESCRIPTEUR;
  assert.equal(text(p.Identifiant), '002044576');
  assert.equal(p.Identifiant['@R'], 'AM');
  assert.equal(text(p.IdentifiantRPPS), '99700506928');
  assert.equal(text(p.Specialite), '01');
  assert.equal(p.Role, undefined, 'Role non transmis par défaut (facultatif dans le XSD)');
  assert.equal(text(find(find(doc, 'Assertion'), 'AttributeValue')), '002044576', 'identifiantFacturation = AM');
  assert.match(xml, /xmlns:urn2="urn:ir:se_rechordonum"/);
  assert.match(xml, /xmlns:urn3="urn:ir:rechordonum"/);
  assert.doesNotMatch(xml, /SousType|MatriculeINS|NumNIR>/, 'pas de balise pour une donnée non renseignée');
});

test('recherche : par INS et par période d’exécution ; rôle configurable', () => {
  const c = { ...parNir, modePatient: 'ins', matriculeINS: '277076322082910', periode: 'execution', sousType: 'MEX' };
  const corps = find(parseXml(buildRechercherOrdonnances({ pro, criteres: c, lps, role: 'Autre' })), 'SE_RECHORDONUM');
  assert.deepEqual(Object.keys(corps).filter((k) => !k.startsWith('@')),
    ['Horodatage', 'VersionNorme', 'TypePrescription', 'SousType', 'DateExecutionDebut', 'DateExecutionFin', 'MatriculeINS', 'PRESCRIPTEUR']);
  assert.equal(text(corps.PRESCRIPTEUR.Role), 'Autre', 'rôle configurable');
  assert.equal(corps.NumNIROD, undefined, 'critères patient exclusifs');
});

test('recherche : service rechercherEPrescription 1.2.1, comme l’exemple officiel', () => {
  const c = { ...parNir, service: 'eprescr', numeroAM: '001095272' };
  const xml = buildRechercherOrdonnances({ pro, criteres: c, lps });
  const doc = parseXml(xml);
  assert.equal(text(find(doc, 'Action')), 'urn:serviceaccueileprescription:1.2.1:rechercherEPrescription');
  assert.equal(actionRecherche('eprescr'), text(find(doc, 'Action')));
  assert.match(xml, /xmlns:urn2="urn:ir:se_recheprescr"/);
  assert.match(xml, /xmlns:urn3="urn:ir:recheprescr"/);
  const corps = find(doc, 'SE_RECHEPRESCR');
  assert.deepEqual(Object.keys(corps).filter((k) => !k.startsWith('@')),
    ['Horodatage', 'TypePrescription', 'DatePrescriptionDebut', 'DatePrescriptionFin', 'NumNIROD', 'DateNai', 'Rang', 'PRESCRIPTEUR']);
  assert.deepEqual(Object.keys(corps.PRESCRIPTEUR).filter((k) => !k.startsWith('@')), ['Identifiant', 'IdentifiantRPPS']);
  const r = parseRechercherOrdonnances(`<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <a:SE_ARRECHEPRESCR xmlns:a="urn:ir:se_ar_recheprescr" xmlns:b="urn:ir:ar_recheprescr"><b:ARRECHEPRESCR><b:PRESCRIPTION><b:Numero>02ZAG1NL1J5AS7ANFH</b:Numero><b:Type>PRODUITS_SANTE</b:Type></b:PRESCRIPTION></b:ARRECHEPRESCR></a:SE_ARRECHEPRESCR>
    </soap:Body></soap:Envelope>`);
  assert.deepEqual(r.prescriptions.map((p) => p.numero), ['02ZAG1NL1J5AS7ANFH']);
});

test('recherche : service 1.0.0 comme l’exemple GIE 2024 (sans norme, spécialité ni rôle)', () => {
  const c = { ...parNir, service: 'ordonum', numeroAM: '001072164' };
  const doc = parseXml(buildRechercherOrdonnances({ pro, criteres: c, lps, role: '' }));
  assert.equal(text(find(doc, 'Action')), RECHERCHE_ACTION);
  assert.equal(actionRecherche(undefined), RECHERCHE_ACTION, 'service par défaut : 1.0.0 norme 07.00');
  const corps = find(doc, 'SE_RECHORDONUM');
  assert.deepEqual(Object.keys(corps).filter((k) => !k.startsWith('@')),
    ['Horodatage', 'TypePrescription', 'DatePrescriptionDebut', 'DatePrescriptionFin', 'NumNIROD', 'DateNai', 'Rang', 'PRESCRIPTEUR']);
  assert.deepEqual(Object.keys(corps.PRESCRIPTEUR).filter((k) => !k.startsWith('@')), ['Identifiant', 'IdentifiantRPPS']);
});

test('recherche : assertion PSC (attributs du cadre TLSi AMO), sans ContexteBAM', () => {
  const xml = buildRechercherOrdonnances({ pro: { ...pro, profession: { code: '10' }, secteurActivite: 'SA07', codeModeExercice: 'L' }, criteres: { ...parNir, service: 'eprescr' }, lps });
  const attrs = [].concat(find(find(parseXml(xml), 'Assertion'), 'AttributeStatement').Attribute);
  assert.deepEqual(attrs.map((a) => [a['@Name'], text(a.AttributeValue)]),
    [['identifiantFacturation', '002044576'], ['codeSpecialiteAMO', '01'], ['secteurActivite', 'SA07'], ['codeModeExercice', 'L']]);
  assert.equal(find(parseXml(xml), 'ContexteBAM'), undefined, 'pas de ContexteBAM (SEL-MP-031)');
  assert.doesNotMatch(xml, /gipProfessionCode/, 'gipProfessionCode non transmis par défaut');
  const avec = buildRechercherOrdonnances({ pro: { ...pro, profession: { code: '10' } }, criteres: { ...parNir, gipProfessionCode: true }, lps });
  assert.match(avec, /Name="gipProfessionCode">\s*<saml2:AttributeValue[^>]*>10</, 'case cochée');
});

test('recherche : contrôle des critères (RG_EP730 à RG_EP750)', () => {
  assert.deepEqual(controlerCriteres(parNir), []);
  assert.match(controlerCriteres({ ...parNir, modePatient: '' }).join(), /critère patient/);
  assert.match(controlerCriteres({ ...parNir, nirOD: '12' }).join(), /NIR de l'ouvrant droit/);
  assert.match(controlerCriteres({ ...parNir, rang: '0' }).join(), /Rang/);
  assert.match(controlerCriteres({ ...parNir, modePatient: 'ins', matriculeINS: 'x' }).join(), /Matricule INS/);
  assert.match(controlerCriteres({ ...parNir, debut: '2022-01-01', fin: '2022-04-01' }).join(), /60 jours/);
  assert.match(controlerCriteres({ ...parNir, debut: '2022-05-10', fin: '2022-05-01' }).join(), /précède/);
  assert.match(controlerCriteres({ ...parNir, type: 'AUTRE' }).join(), /Type/);
  assert.match(controlerCriteres({ ...parNir, numeroAM: '123' }).join(), /AM/);
  assert.deepEqual(controlerCriteres({ ...parNir, periode: '' }), [], 'période facultative');
  assert.deepEqual(controlerCriteres({ ...parNir, specialite: '' }), [], 'spécialité facultative');
  assert.match(controlerCriteres({ ...parNir, service: 'x' }).join(), /Service/);
});

test('recherche : lecture de SE_ARRECHORDONUM (prescriptions, erreurs, SOAP Fault)', () => {
  const r = parseRechercherOrdonnances(`<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <ns1:SE_ARRECHORDONUM xmlns:ns1="urn:ir:se_ar_rechordonum" xmlns:ns2="urn:ir:ar_rechordonum">
      <ns2:Horodatage>2026-11-29T13:00:00+01:00</ns2:Horodatage>
      <ns2:ARRECHORDONUM><ns2:PRESCRIPTION><ns2:Numero>02ZAG1NL1J5AS7ANFH</ns2:Numero><ns2:Type>PRODUITS_SANTE</ns2:Type></ns2:PRESCRIPTION>
        <ns2:PATIENT><ns2:NumNIR>1760163220758</ns2:NumNIR><ns2:Rang>1</ns2:Rang><ns2:DateNai>1976-01-01</ns2:DateNai></ns2:PATIENT></ns2:ARRECHORDONUM>
      <ns2:ARRECHORDONUM><ns2:PRESCRIPTION><ns2:Numero>0ABCDEFGHIJKLMNOPQ</ns2:Numero><ns2:Type>PRODUITS_SANTE</ns2:Type><ns2:SousType>MEX</ns2:SousType></ns2:PRESCRIPTION></ns2:ARRECHORDONUM>
    </ns1:SE_ARRECHORDONUM></soap:Body></soap:Envelope>`);
  assert.equal(r.prescriptions.length, 2);
  assert.deepEqual(r.prescriptions.map((p) => [p.numero, p.sousType]), [['02ZAG1NL1J5AS7ANFH', ''], ['0ABCDEFGHIJKLMNOPQ', 'MEX']]);
  assert.equal(r.prescriptions[0].patient.dateNaissance, '1976-01-01');
  const e = parseRechercherOrdonnances(`<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <a:SE_ARRECHORDONUM xmlns:a="urn:ir:se_ar_rechordonum"><a:ERREUR><a:Code>EP2_001</a:Code><a:Severite>BLOQUANT</a:Severite><a:Libelle>Rôle non autorisé</a:Libelle></a:ERREUR></a:SE_ARRECHORDONUM>
    </soap:Body></soap:Envelope>`);
  assert.deepEqual(e.erreurs, [{ code: 'EP2_001', severite: 'BLOQUANT', libelle: 'Rôle non autorisé' }]);
  assert.equal(e.prescriptions.length, 0);
  assert.equal(parseRechercherOrdonnances('rien').erreur, 'Réponse non SOAP');
});

test('recherche : masquée pour un pharmacien (réservée aux prescripteurs)', () => {
  assert.equal(rechercheAutorisee({ profession: { code: '21' } }), false);
  assert.equal(rechercheAutorisee({ profession: { code: '10' } }), true);
  assert.equal(rechercheAutorisee({ profession: null }), true, 'profession inconnue : non masquée');
});
