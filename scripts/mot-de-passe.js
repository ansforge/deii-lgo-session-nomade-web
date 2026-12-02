/**
 * Administration locale des mots de passe des comptes du POC (base SQLite de config.yml).
 *   node scripts/mot-de-passe.js            liste les comptes (login, RPPS, nom)
 *   node scripts/mot-de-passe.js <login>    nouveau mot de passe, saisi deux fois sans écho
 * Le compte, son RPPS et ses MIE enrôlés sont conservés.
 */
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig, ROOT } from '../src/config.js';
import { openDb } from '../src/db.js';
import { Comptes, MOT_DE_PASSE_MIN } from '../src/comptes.js';

/** Saisie sans écho dans le terminal. */
function saisirMasque(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.stdoutMuted = false;
    rl._writeToOutput = (s) => {
      if (!rl.stdoutMuted) rl.output.write(s);
    };
    rl.question(question, (r) => {
      rl.close();
      process.stdout.write('\n');
      resolve(r);
    });
    rl.stdoutMuted = true;
  });
}

const cfg = loadConfig();
const db = openDb(path.resolve(ROOT, cfg.app.dataDir || 'data', 'lps-poc.db'));
const comptes = new Comptes(db);
const login = process.argv[2];

if (!login) {
  const lignes = db.prepare('SELECT login, rpps, nom, prenom FROM users ORDER BY login').all();
  if (!lignes.length) console.log('Aucun compte.');
  for (const c of lignes) console.log(`${c.login}\tRPPS ${c.rpps}\t${[c.prenom, c.nom].filter(Boolean).join(' ')}`);
  console.log('\nRéinitialiser : node scripts/mot-de-passe.js <login>');
} else if (!comptes.parLogin(login)) {
  console.error(`Compte inconnu : ${login} (sans argument : liste des comptes)`);
  process.exitCode = 1;
} else {
  const mdp = await saisirMasque(`Nouveau mot de passe pour ${login} (${MOT_DE_PASSE_MIN} caractères au minimum) : `);
  const conf = await saisirMasque('Confirmation : ');
  if (mdp !== conf) {
    console.error('Les deux saisies diffèrent : rien n\'est changé.');
    process.exitCode = 1;
  } else {
    const r = await comptes.changerMotDePasse(login, mdp);
    if (r.erreur) {
      console.error(r.erreur);
      process.exitCode = 1;
    } else console.log(`Mot de passe de ${login} remplacé (compte et MIE conservés).`);
  }
}
