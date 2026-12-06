/**
 * Rôle administrateur des comptes du POC (base SQLite de config.yml).
 *   node scripts/admin.js                    liste les comptes et leur rôle
 *   node scripts/admin.js <login>            donne le rôle administrateur
 *   node scripts/admin.js <login> --retirer  retire le rôle administrateur
 * Un administrateur se connecte par login et mot de passe, puis active ou désactive l'accès hors PSC (/admin).
 */
import path from 'node:path';
import { loadConfig, ROOT } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Comptes } from '../src/comptes.js';

const cfg = loadConfig();
const db = openDb(path.resolve(ROOT, cfg.app.dataDir || 'data', 'lps-poc.db'));
const comptes = new Comptes(db);
const [login, option] = process.argv.slice(2);

if (!login) {
  const lignes = db.prepare('SELECT login, rpps, nom, prenom, admin FROM users ORDER BY login').all();
  if (!lignes.length) console.log('Aucun compte.');
  for (const c of lignes) {
    console.log(`${c.login}\tRPPS ${c.rpps}\t${[c.prenom, c.nom].filter(Boolean).join(' ')}${c.admin ? '\tADMINISTRATEUR' : ''}`);
  }
  console.log('\nDonner le rôle : node scripts/admin.js <login>   ·   le retirer : node scripts/admin.js <login> --retirer');
} else {
  const retirer = option === '--retirer';
  const r = comptes.definirAdmin(login, !retirer);
  if (r.erreur) {
    console.error(`${r.erreur} (sans argument : liste des comptes)`);
    process.exitCode = 1;
  } else console.log(`${r.compte.login} : rôle administrateur ${retirer ? 'retiré' : 'attribué'}.`);
}
