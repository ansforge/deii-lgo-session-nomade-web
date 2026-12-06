import test from 'node:test';
import assert from 'node:assert/strict';
import { AccesHorsPsc } from '../src/horsPsc.js';
import { horsPscMiddleware, refuserHorsPsc } from '../src/routes/horsPsc.js';

const MIN = 60000;

test('accès hors PSC : valeurs par défaut (désactivé tant qu\'un administrateur ne l\'active pas, code PIN exigé)', () => {
  const a = new AccesHorsPsc({ sessionNomade: { inactiviteMinutes: 5 } });
  assert.equal(a.autorise, true);
  assert.equal(a.actif, false);
  a.activer(true, 'admin');
  assert.equal(a.actif, true);
  assert.equal(a.userVerification, 'required');
  assert.equal(a.dureeMaxMs, 240 * MIN);
  assert.equal(a.inactiviteMs, 5 * MIN);
  const retire = new AccesHorsPsc({ accesHorsPsc: { actif: false } });
  assert.equal(retire.actif, false);
  assert.throws(() => retire.activer(true, 'admin'), /retiré par la configuration/);
});

test('accès hors PSC : fin après inactivité ou durée maximale', () => {
  const a = new AccesHorsPsc({ accesHorsPsc: { dureeMaxMinutes: 60, inactiviteMinutes: 10 } });
  const t0 = 1_000_000;
  const e = a.ouvrir('cle', t0);
  assert.equal(a.evaluer(e, t0 + 9 * MIN), null);
  assert.equal(a.evaluer(e, t0 + 10 * MIN), 'inactivite');
  e.derniereActivite = t0 + 55 * MIN;
  assert.equal(a.evaluer(e, t0 + 59 * MIN), null);
  assert.equal(a.evaluer(e, t0 + 60 * MIN), 'dureeMax');
});

test('middleware : session expirée → compte déconnecté et motif mémorisé', () => {
  const a = new AccesHorsPsc({ accesHorsPsc: { inactiviteMinutes: 1 } });
  a.activer(true, 'admin');
  const req = { session: { compteId: 3, horsPsc: a.ouvrir('cle', Date.now() - 2 * MIN) } };
  const res = { locals: {} };
  let suite = false;
  horsPscMiddleware(a)(req, res, () => (suite = true));
  assert.ok(suite);
  assert.equal(req.session.horsPsc, undefined);
  assert.equal(req.session.compteId, undefined);
  assert.match(req.session.horsPscTermine, /inactivité/);
});

test('middleware : session valide → activité notée, état exposé aux vues', () => {
  const a = new AccesHorsPsc({});
  a.activer(true, 'admin');
  const req = { session: { compteId: 3, horsPsc: a.ouvrir('cle', Date.now() - 1000) } };
  const res = { locals: {} };
  horsPscMiddleware(a)(req, res, () => {});
  assert.ok(Date.now() - req.session.horsPsc.derniereActivite < 100);
  assert.equal(res.locals.horsPsc.credentialId, 'cle');
});

test('API PSC refusées pendant un accès hors PSC (503), sans effet sinon', () => {
  let rendu = null;
  const res = { status: (s) => ({ render: (v, d) => (rendu = { s, v, d }), json: (d) => (rendu = { s, d }) }) };
  refuserHorsPsc({ session: { horsPsc: {} }, accepts: () => 'html' }, res, () => assert.fail('ne doit pas passer'));
  assert.equal(rendu.s, 503);
  let suite = false;
  refuserHorsPsc({ session: {} }, res, () => (suite = true));
  assert.ok(suite);
});
