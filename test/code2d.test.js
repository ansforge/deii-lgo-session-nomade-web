import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import jsQR from 'jsqr';
import { code2D, contenuCode2D } from '../src/soap/code2d.js';
import { parseConsulterEPrescription } from '../src/soap/eprescription.js';

const reponse = () => parseConsulterEPrescription(fs.readFileSync(new URL('./fixtures/eprescription-consultation.xml', import.meta.url), 'utf8'));

/** Dessine la matrice du QR code (avec une zone de silence) et la décode comme le ferait une douchette. */
function decoder(qr, echelle = 4, marge = 4) {
  const n = qr.modules.size;
  const cote = (n + 2 * marge) * echelle;
  const pixels = new Uint8ClampedArray(cote * cote * 4).fill(255);
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!qr.modules.get(y, x)) continue;
      for (let dy = 0; dy < echelle; dy++) {
        for (let dx = 0; dx < echelle; dx++) {
          const i = (((y + marge) * echelle + dy) * cote + (x + marge) * echelle + dx) * 4;
          pixels[i] = pixels[i + 1] = pixels[i + 2] = 0;
        }
      }
    }
  }
  return jsQR(pixels, cote, cote);
}

test('code 2D : contenu JSON compact au format du standard (version 2)', () => {
  const c = contenuCode2D(reponse());
  assert.equal(c.json, '{"S":{"V":2},"D":{"ID":"0POCFICTIF00000001","P":{"N":"FICTIF","P":"CAMILLE","D":"1980-02-02"},"M":{"RPPS":"99700000001","AM":"009999991"}}}');
  assert.doesNotMatch(c.json, /\s/, 'aucun espace insignifiant');
});

test('code 2D : QR code conforme (correction M, version ≤ 13) et relu à l’identique', async () => {
  const r = await code2D(reponse());
  assert.equal(r.erreur, undefined);
  assert.ok(r.version <= 13, `version ${r.version}`);
  assert.equal(r.qr.errorCorrectionLevel.bit, 0, 'niveau M');
  assert.match(r.svg, /^<svg/);
  const lu = decoder(r.qr);
  assert.ok(lu, 'QR code décodé');
  assert.equal(lu.data, r.json);
  assert.deepEqual(JSON.parse(lu.data).D.P, { N: 'FICTIF', P: 'CAMILLE', D: '1980-02-02' });
});

test('code 2D : caractères accentués encodés en UTF-8 (mode binaire)', async () => {
  const base = reponse();
  const r = await code2D({ ...base, patient: { ...base.patient, nom: 'ÉLOÏSE-DUPRÉ', prenom: 'Zoé' } });
  const lu = decoder(r.qr);
  assert.equal(JSON.parse(lu.data).D.P.N, 'ÉLOÏSE-DUPRÉ');
  assert.deepEqual([...Buffer.from('é', 'utf8')], [0xc3, 0xa9]);
});

test('code 2D : non reconstituable sans le nom du patient (ordonnance non exécutée)', async () => {
  const base = reponse();
  const r = await code2D({ ...base, patient: { ...base.patient, nom: '' } });
  assert.match(r.manque.join(), /nom du patient/);
  assert.equal(r.svg, undefined);
});
