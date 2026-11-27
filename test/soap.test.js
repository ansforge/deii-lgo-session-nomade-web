import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInsiRequest, parseInsiResponse } from '../src/soap/insi.js';
import { buildDmpTestExistence, parseDmpTestExistence } from '../src/soap/dmp.js';
import { contexteProfessionnel, listActivites, choixLieuRequis } from '../src/psc/professionnel.js';
import { parseXml, prettyXml, find } from '../src/soap/xml.js';

const cfg = {
  professionnels: {
    default: { identifiantFacturation: '001016922', codeSpecialiteAMO: '01' },
    '899700506928': { identifiantStructure: '10B0214185' },
  },
};
const lpsInsi = { idam: 'TESTCNDA0000', idamR: '4', version: '1.00.00', instance: 'inst-1', nom: 'LPS GIE SV', samlIssuer: '1.2.250.1.241.1.1.356' };
const lpsDmp = { lpsId: '01.01.01.01', nom: 'LPS_ANS', version: '1.0', homologation: 'ANS-745952-tmp4', oidRacine: '1.3.6.1.4.1.48364', authnContextClassRef: 'AUTH_PRO_SANTE_CONNECT', authentificationMode: 'DIRECTE' };

const userinfo = {
  SubjectNameID: '899700506928',
  family_name: 'DOC',
  given_name: 'JEAN',
  SubjectRefPro: {
    exercices: [
      {
        codeProfession: '10',
        codeTypeSavoirFaire: 'S',
        codeSavoirFaire: 'SM26',
        nomDexercice: 'DOC',
        prenomDexercice: 'JEAN',
        activities: [
          { codeSecteurDActivite: 'SA07', raisonSocialeSite: 'CABINET A', numeroSiretSite: '12345678900011' },
          { codeSecteurDActivite: 'SA01', raisonSocialeSite: 'CH B', numeroFinessSite: '750000001' },
        ],
      },
    ],
  },
};

const LIEU_0 = 'SubjectRefPro.exercices[0].activities[0]';
const LIEU_1 = 'SubjectRefPro.exercices[0].activities[1]';

test('contexte professionnel : lieu choisi, rôles et compléments de configuration', () => {
  const lieux = listActivites(userinfo);
  assert.deepEqual(lieux.map((l) => l.key), [LIEU_0, LIEU_1]);
  assert.equal(choixLieuRequis(userinfo), true); // deux lieux
  const pro = contexteProfessionnel(userinfo, { key: LIEU_1 }, cfg);
  assert.equal(pro.nationalId, '899700506928');
  assert.equal(pro.profession.code, '10');
  assert.equal(pro.specialite.code, 'SM26');
  assert.equal(pro.secteurActivite, 'SA01');
  assert.equal(pro.identifiantStructure, '10B0214185'); // forcé par la configuration
  assert.equal(pro.identifiantFacturation, '001016922');

  const autre = contexteProfessionnel({ ...userinfo, SubjectNameID: '8000' }, { key: LIEU_1 }, cfg);
  assert.equal(autre.identifiantStructure, '1750000001'); // FINESS préfixé 1
  assert.equal(contexteProfessionnel(userinfo, { key: 'inconnue' }, cfg).activiteKey, LIEU_0);
  // Surcharges saisies dans la fenêtre de choix
  const saisi = contexteProfessionnel({ ...userinfo, SubjectNameID: '8000' }, { key: LIEU_0, secteur: 'sa09', identifiantStructure: 'X1' }, cfg);
  assert.equal(saisi.secteurActivite, 'SA09');
  assert.equal(saisi.identifiantStructure, 'X1');
});

test('lieux : formats de userinfo différents (secteur SAxx^OID, autres noms de champs)', () => {
  const ui = {
    SubjectNameID: '810100000001',
    SubjectRefPro: {
      exercices: [
        {
          codeProfession: '21',
          activities: [
            { Secteur_Activite: 'SA01^1.2.250.1.71.4.2.4', identifiantTechniqueDeLaStructure: 'R10000123', libelleSecteurActivite: 'Établissement public' },
          ],
        },
      ],
    },
  };
  const lieux = listActivites(ui);
  assert.equal(lieux.length, 1);
  assert.equal(lieux[0].secteur, 'SA01');
  assert.equal(lieux[0].identifiantStructure, 'R10000123');
  assert.equal(choixLieuRequis(ui), false); // un seul lieu, secteur connu
  const pro = contexteProfessionnel(ui, null, cfg);
  assert.equal(pro.profession.code, '21');
  assert.equal(pro.secteurActivite, 'SA01');

  // Cas réels PSC : hôpital (FINESS) et cabinet SA07 (ancien identifiant 4 + RPPS rang)
  const reel = {
    SubjectRefPro: {
      exercices: [
        {
          codeProfession: '10',
          activities: [
            { codeSecteurDActivite: 'SA01', raisonSocialeSite: 'HOPITAL GENERIQUE FIN VARI', numeroFinessSite: '0B0214185', identifiantTechniqueDeLaStructure: 'F0B0214185' },
            { codeSecteurDActivite: 'SA07', raisonSocialeSite: 'CABINET M DOC0050692', ancienIdentifiantDeLaStructure: '499700506928008', identifiantTechniqueDeLaStructure: 'R108201' },
          ],
        },
      ],
    },
  };
  assert.deepEqual(listActivites(reel).map((l) => l.identifiantStructure), ['10B0214185', '499700506928008']);

  // Un libellé de secteur n'est pas pris pour un code
  const sansCode = { SubjectRefPro: { exercices: [{ activities: [{ libelleSecteur: 'Cabinet', numeroSiretSite: '123' }] }] } };
  assert.equal(listActivites(sansCode)[0].secteur, '');
  assert.equal(choixLieuRequis(sansCode), true);
  assert.equal(choixLieuRequis({}), true);
});

test('requête INSi : XML valide, traits et contexte injectés et échappés', () => {
  const pro = contexteProfessionnel(userinfo, { key: LIEU_0 }, cfg);
  const xml = buildInsiRequest({ pro, patient: { nomNaissance: "D'ARC & CO", prenom: 'JEANNE', sexe: 'F', dateNaissance: '1981-01-01' }, lps: lpsInsi });
  const doc = parseXml(xml);
  assert.equal(find(doc, 'NomNaissance'), "D'ARC & CO");
  assert.equal(find(doc, 'IDAM')['#text'], 'TESTCNDA0000');
  assert.match(xml, /<urn:Emetteur>899700506928<\/urn:Emetteur>/);
  assert.match(xml, /Name="identifiantFacturation">\s*<saml2:AttributeValue[^>]*>001016922</);
  assert.match(xml, /Name="secteurActivite">\s*<saml2:AttributeValue[^>]*>SA07</);
  assert.doesNotMatch(xml, /LieuNaissance/);
});

test('réponse INSi : CR 00, INS actif et traits (zéros conservés)', () => {
  const rep = `<?xml version="1.0"?><S:Envelope xmlns:S="http://www.w3.org/2003/05/soap-envelope"><S:Body>
    <ns2:RESULTAT xmlns:ns2="http://www.cnamts.fr/INSiResultat"><ns2:CR><ns2:CodeCR>00</ns2:CodeCR><ns2:LibelleCR>OK</ns2:LibelleCR></ns2:CR>
    <ns2:INDIVIDU><ns2:INSACTIF><ns2:IdIndividu><ns2:NumIdentifiant>1810163220751</ns2:NumIdentifiant><ns2:Cle>06</ns2:Cle></ns2:IdIndividu>
    <ns2:OID>1.2.250.1.213.1.4.10</ns2:OID></ns2:INSACTIF>
    <ns2:TIQ><ns2:NomNaissance>ADRDEUX</ns2:NomNaissance><ns2:ListePrenom>LAURENT PAUL</ns2:ListePrenom>
    <ns2:Sexe>M</ns2:Sexe><ns2:DateNaissance>1981-01-01</ns2:DateNaissance><ns2:LieuNaissance>63220</ns2:LieuNaissance></ns2:TIQ></ns2:INDIVIDU>
    </ns2:RESULTAT></S:Body></S:Envelope>`;
  const r = parseInsiResponse(rep);
  assert.equal(r.codeCR, '00');
  assert.equal(r.individus.length, 1);
  assert.equal(r.individus[0].ins.matricule, '181016322075106');
  assert.equal(r.individus[0].ins.oid, '1.2.250.1.213.1.4.10');
  assert.equal(r.individus[0].traits.listePrenom, 'LAURENT PAUL');
  assert.equal(r.individus[0].traits.prenom, 'LAURENT'); // déduit de ListePrenom
});

test('réponse SOAP Fault (SOAP 1.2)', () => {
  const rep = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><soap:Fault>
    <soap:Code><soap:Value>soap:Sender</soap:Value><soap:Subcode><soap:Value>siram:Client</soap:Value></soap:Subcode></soap:Code>
    <soap:Reason><soap:Text xml:lang="fr">Requête invalide</soap:Text></soap:Reason></soap:Fault></soap:Body></soap:Envelope>`;
  const r = parseInsiResponse(rep);
  assert.equal(r.fault.code, 'soap:Sender');
  assert.equal(r.fault.subcode, 'siram:Client');
  assert.equal(r.fault.reason, 'Requête invalide');
});

test('requête DMP TD0.2 : assertion VIHF et identifiant patient', () => {
  const pro = contexteProfessionnel(userinfo, { key: LIEU_0 }, cfg);
  const xml = buildDmpTestExistence({ pro, patient: { ins: '277076322082910', oid: '1.2.250.1.213.1.4.10' }, dmp: lpsDmp });
  parseXml(xml); // bien formé
  assert.match(xml, /277076322082910\^\^\^&amp;1\.2\.250\.1\.213\.1\.4\.10&amp;ISO\^NH/);
  assert.match(xml, /code="10" codeSystem="1\.2\.250\.1\.71\.1\.2\.7" displayName="Médecin"/);
  assert.match(xml, /code="SM26"/);
  assert.match(xml, /SA07\^1\.2\.250\.1\.71\.4\.2\.4/);
  assert.match(xml, /displayName="Accès normal"/);
  assert.match(xml, /<value root="1\.2\.250\.1\.213\.1\.4\.10" extension="277076322082910"\/>/);
  assert.match(xml, /<processingCode code="D"\/>/);
});

test('réponse DMP TD0.2 : résultat, patient et éléments codés', () => {
  const rep = `--uuid:x\r\nContent-Type: application/xop+xml\r\n\r\n<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body>
    <PRPA_IN201306UV02 xmlns="urn:hl7-org:v3"><acknowledgement typeCode="AA"><targetMessage/></acknowledgement>
    <controlActProcess><subject><registrationEvent><subject1><patient><id root="1.2.250.1.213.1.4.10" extension="277076322082910"/>
    <statusCode code="active"/><patientPerson><name><family qualifier="BR">TEST</family><given>NATHALIE</given></name>
    <administrativeGenderCode code="F"/><birthTime value="19770724"/></patientPerson>
    <subjectOf2><administrativeObservation><code code="DMP_AUTORISATION" displayName="Autorisation"/><value code="VALIDE"/></administrativeObservation></subjectOf2>
    </patient></subject1></registrationEvent></subject><queryAck><queryResponseCode code="OK"/></queryAck></controlActProcess>
    </PRPA_IN201306UV02></soap:Body></soap:Envelope>\r\n--uuid:x--`;
  const r = parseDmpTestExistence(rep);
  assert.equal(r.acquittement, 'AA');
  assert.equal(r.queryResponseCode, 'OK');
  assert.equal(r.patient.nom, 'TEST (naissance)');
  assert.equal(r.patient.naissance, '24/07/1977');
  assert.ok(r.codes.some((c) => c.code === 'DMP_AUTORISATION'));
  assert.ok(r.codes.some((c) => c.code === 'VALIDE'));
});

test('identifiants (MessageID, assertion, message, requête) renouvelés à chaque requête', () => {
  const pro = contexteProfessionnel(userinfo, { key: LIEU_0 }, cfg);
  const patient = { ins: '277076322082910', oid: '1.2.250.1.213.1.4.10' };
  const ids = (xml) => ({
    messageId: /<MessageID[^>]*>urn:([0-9a-f-]{36})<\/MessageID>/.exec(xml)?.[1],
    assertion: /Assertion[^>]* ID="_([0-9a-f-]{36})"/.exec(xml)?.[1],
    message: /<id root="[^"]+\.1\.1" extension="([0-9a-f-]{36})"/.exec(xml)?.[1],
    query: /<queryId root="[^"]+" extension="([0-9a-f-]{36})"/.exec(xml)?.[1],
  });
  const a = ids(buildDmpTestExistence({ pro, patient, dmp: lpsDmp }));
  const b = ids(buildDmpTestExistence({ pro, patient, dmp: lpsDmp }));
  for (const k of Object.keys(a)) {
    assert.ok(a[k], `${k} présent`);
    assert.notEqual(a[k], b[k], `${k} renouvelé`);
  }
  const all = Object.values(a);
  assert.equal(new Set(all).size, all.length, 'identifiants distincts entre eux');
});

test('prettyXml indente sans perdre le contenu', () => {
  const p = prettyXml('<a><b x="1">t</b><c/></a>');
  assert.equal(p, '<a>\n  <b x="1">t</b>\n  <c/>\n</a>');
});
