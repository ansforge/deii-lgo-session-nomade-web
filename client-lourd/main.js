'use strict';
/**
 * Client lourd de démonstration (Electron). Le processus principal garde le jeton poste et fait tous
 * les appels réseau (module src/protocole.js) ; la fenêtre n'a ni Node ni accès au jeton : elle passe
 * par les fonctions exposées dans preload.js.
 * Serveur : variable LPS_SERVEUR ou option --serveur (défaut http://localhost:3000).
 */
const path = require('node:path');
const os = require('node:os');
const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { connecter } = require('./src/protocole');

const i = process.argv.indexOf('--serveur');
const SERVEUR = (i > 0 && process.argv[i + 1]) || process.env.LPS_SERVEUR || 'http://localhost:3000';

let fenetre = null;
let session = null;
let connexionEnCours = false;

const journal = (msg) => fenetre?.webContents.send('journal', msg);

function creerFenetre() {
  fenetre = new BrowserWindow({
    width: 1080,
    height: 800,
    minWidth: 760,
    title: 'LPS client lourd — POC',
    backgroundColor: '#f6f6f6',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  fenetre.setMenuBarVisibility(false);
  fenetre.loadFile(path.join(__dirname, 'ui', 'index.html'));
}

// La fenêtre n'affiche que l'interface locale : pas de navigation ni de nouvelle fenêtre
app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (e) => e.preventDefault());
});

/** Résultat transmis à la fenêtre : { ok, donnees } ou { ok: false, erreur, status }. */
const traiter = async (fn) => {
  try {
    return { ok: true, donnees: await fn() };
  } catch (e) {
    if (e.status === 401) session = null; // session terminée : jeton inutilisable
    return { ok: false, erreur: e.message, status: e.status ?? 0, corps: e.corps ?? null };
  }
};
const exigerSession = () => {
  if (!session) throw Object.assign(new Error('Client non connecté.'), { status: 401 });
  return session;
};

ipcMain.handle('config', () => ({ serveur: SERVEUR, poste: os.hostname() }));

ipcMain.handle('connecter', (_e, mode) =>
  traiter(async () => {
    if (connexionEnCours) throw new Error('Connexion déjà en cours dans le navigateur.');
    connexionEnCours = true;
    try {
      const nouvelle = await connecter({
        serveur: SERVEUR,
        mode: mode === 'nomade' ? 'nomade' : '',
        libelle: os.hostname(),
        ouvrir: (url) => shell.openExternal(url),
        journal,
      });
      // Changement d'utilisateur ou déverrouillage : l'ancien poste quitte la session
      if (session) {
        await session.quitter();
        journal('Ancien poste du client retiré de la session');
      }
      session = nouvelle;
      if (fenetre) {
        if (fenetre.isMinimized()) fenetre.restore();
        fenetre.show();
        fenetre.focus();
      }
      return { mode: session.mode };
    } finally {
      connexionEnCours = false;
    }
  })
);

ipcMain.handle('etat', () => traiter(() => exigerSession().etat()));
ipcMain.handle('activite', () => traiter(() => exigerSession().activite()));
ipcMain.handle('insi', (_e, patient) => traiter(() => exigerSession().insi(patient)));
ipcMain.handle('dmp', (_e, p) => traiter(() => exigerSession().dmp(p)));
// Poste verrouillé : le navigateur s'ouvre sur la page de déverrouillage (MIE du titulaire) ; même jeton
ipcMain.handle('deverrouiller', () =>
  traiter(async () => {
    const { url, expires_in: duree } = await exigerSession().deverrouillage();
    await shell.openExternal(url);
    journal(`Navigateur ouvert sur la page de déverrouillage (valable ${duree} s)`);
    return { duree };
  })
);
ipcMain.handle('quitter', () =>
  traiter(async () => {
    if (session) await session.quitter();
    session = null;
    return { ok: true };
  })
);

app.whenReady().then(creerFenetre);
app.on('window-all-closed', async () => {
  // Fermeture du client : il quitte la session sur ce poste (les autres postes continuent)
  if (session) await session.quitter();
  session = null;
  app.quit();
});
