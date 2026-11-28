'use strict';
/**
 * Protocole du client lourd avec l'appli POC (architecture mixte navigateur + client lourd + serveur).
 * Module autonome (Node >= 20, sans dépendance, sans Electron) : il sert de référence pour un portage
 * dans un autre langage (C#, Delphi, Java…).
 *
 *  1. PKCE : code_verifier aléatoire, code_challenge = BASE64URL(SHA256(code_verifier))   (RFC 7636)
 *  2. Écoute locale sur http://127.0.0.1:<port libre>/retour                              (RFC 8252)
 *  3. Navigateur système ouvert sur <serveur>/poste/connexion?redirect_uri=…&state=…
 *       &code_challenge=…&code_challenge_method=S256&libelle=…[&mode=nomade]
 *     L'utilisateur s'y authentifie (Pro Santé Connect, MIE de la session nomade, ou accès hors PSC)
 *     et autorise le client.
 *  4. Retour du navigateur : GET /retour?code=…&state=…  (state vérifié)
 *  5. POST <serveur>/poste/jeton  grant_type=authorization_code, code, code_verifier, redirect_uri
 *       -> { access_token, token_type: "Bearer", expires_in, mode: "psc" | "horsPsc" }
 *  6. Appels : Authorization: Bearer <access_token>, Accept: application/json
 *       GET  /poste/api/session    état (ne compte pas comme activité)
 *       POST /poste/api/activite   signal d'activité de l'utilisateur
 *       POST /poste/api/insi       { nomNaissance, prenom, sexe, dateNaissance, lieuNaissance }
 *       POST /poste/api/dmp        { ins, oid }   (test d'existence TD0.2)
 *       POST /poste/api/deverrouillage   poste verrouillé : { url } à ouvrir dans le navigateur, où
 *                                        le titulaire présente son MIE (même poste, même jeton)
 *       POST /poste/api/quitter
 *     Statuts : 401 session terminée (se reconnecter), 440 poste verrouillé (déverrouillage dans le
 *     navigateur), 503 API PSC indisponibles (accès hors PSC), 409 lieu d'exercice à choisir.
 */
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const b64url = (buf) => buf.toString('base64url');
const CHEMIN_RETOUR = '/retour';

function genererPkce() {
  const verifier = b64url(crypto.randomBytes(32)); // 43 caractères
  return { verifier, challenge: b64url(crypto.createHash('sha256').update(verifier).digest()) };
}

/** Ouvre une URL dans le navigateur par défaut du système (sans passer par un shell). */
function ouvrirNavigateurSysteme(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).unref();
}

const pageRetour = (ok) => `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Client lourd</title></head>
<body style="font-family:Segoe UI,Arial,sans-serif;text-align:center;margin-top:15vh;color:#161616">
<h1>${ok ? '✅ Client lourd connecté' : '⚠️ Connexion du client lourd interrompue'}</h1>
<p>Vous pouvez fermer cet onglet et revenir à l'application.</p></body></html>`;

/**
 * Écoute le retour du navigateur sur 127.0.0.1 (port choisi par le système). Les requêtes dont le
 * state ne correspond pas sont ignorées (réponse 400) sans interrompre l'attente.
 */
async function ecouterRetour(state, delaiMs) {
  let resoudre, rejeter;
  const resultat = new Promise((ok, ko) => ((resoudre = ok), (rejeter = ko)));
  const serveur = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || u.pathname !== CHEMIN_RETOUR || u.searchParams.get('state') !== state) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Requête inattendue.');
      return;
    }
    const params = Object.fromEntries(u.searchParams);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(pageRetour(Boolean(params.code)));
    resoudre(params);
  });
  await new Promise((ok, ko) => {
    serveur.once('error', ko);
    serveur.listen(0, '127.0.0.1', ok);
  });
  const minuteur = setTimeout(() => rejeter(new Error(`Pas de retour du navigateur en ${Math.round(delaiMs / 60000)} min : connexion abandonnée.`)), delaiMs);
  return {
    redirectUri: `http://127.0.0.1:${serveur.address().port}${CHEMIN_RETOUR}`,
    resultat,
    fermer() {
      clearTimeout(minuteur);
      serveur.close();
      serveur.closeAllConnections?.();
    },
  };
}

class ErreurPoste extends Error {
  constructor(message, status, corps) {
    super(message);
    this.status = status;
    this.corps = corps;
  }
  get terminee() {
    return this.status === 401;
  }
  get verrouille() {
    return this.status === 440;
  }
}

/**
 * Connexion du client : navigateur système, retour local, échange du code.
 * @param {string} opts.serveur  URL de l'appli POC (ex. http://localhost:3000)
 * @param {''|'nomade'} [opts.mode]  'nomade' : changement d'utilisateur / déverrouillage avec le MIE
 * @param {string} [opts.libelle]  nom du poste affiché dans la session nomade
 * @param {(url: string) => any} [opts.ouvrir]  ouverture du navigateur (Electron : shell.openExternal)
 * @param {(msg: string) => void} [opts.journal]
 * @returns {Promise<SessionPoste>}
 */
async function connecter({ serveur, mode = '', libelle = '', ouvrir = ouvrirNavigateurSysteme, journal = () => {}, delaiMs = 5 * 60000 }) {
  const pkce = genererPkce();
  const state = b64url(crypto.randomBytes(16));
  const retour = await ecouterRetour(state, delaiMs);
  try {
    const url = new URL('/poste/connexion', serveur);
    const params = { redirect_uri: retour.redirectUri, state, code_challenge: pkce.challenge, code_challenge_method: 'S256', libelle };
    if (mode) params.mode = mode;
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    journal(`Navigateur ouvert sur ${url.origin}/poste/connexion${mode ? ' (mode ' + mode + ')' : ''} · retour attendu sur ${retour.redirectUri}`);
    await ouvrir(url.toString());

    const p = await retour.resultat;
    if (p.error) throw new ErreurPoste(p.error === 'access_denied' ? 'Connexion refusée dans le navigateur.' : `Erreur renvoyée : ${p.error}`, 0);
    journal('Code reçu sur le retour local : échange avec le code_verifier PKCE');

    const t0 = Date.now();
    const r = await fetch(new URL('/poste/jeton', serveur), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: p.code, code_verifier: pkce.verifier, redirect_uri: retour.redirectUri }),
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new ErreurPoste(`Échange du code refusé : ${j.error_description || j.error || 'HTTP ' + r.status}`, r.status, j);
    journal(`Jeton poste obtenu (${Date.now() - t0} ms, mode ${j.mode}, valable ${Math.round(j.expires_in / 60)} min au plus)`);
    return new SessionPoste(serveur, j.access_token, j.mode);
  } finally {
    retour.fermer();
  }
}

/** Appels de l'API du poste avec le jeton (jamais affiché ni écrit dans le journal). */
class SessionPoste {
  #jeton;
  constructor(serveur, jeton, mode) {
    this.serveur = serveur;
    this.#jeton = jeton;
    this.mode = mode;
  }

  async appel(chemin, { methode = 'GET', corps } = {}) {
    const r = await fetch(new URL(chemin, this.serveur), {
      method: methode,
      headers: {
        Authorization: `Bearer ${this.#jeton}`,
        Accept: 'application/json',
        ...(corps ? { 'Content-Type': 'application/json' } : {}),
      },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    const c = await r.json().catch(() => ({}));
    if (r.ok) return c;
    const message =
      r.status === 440 ? 'Session verrouillée sur ce poste.' : c.erreur || (c.motif ? `Session terminée : ${c.motif}.` : `HTTP ${r.status}`);
    throw new ErreurPoste(message, r.status, c);
  }

  etat() {
    return this.appel('/poste/api/session');
  }
  activite() {
    return this.appel('/poste/api/activite', { methode: 'POST' });
  }
  insi(patient) {
    return this.appel('/poste/api/insi', { methode: 'POST', corps: patient });
  }
  dmp({ ins, oid }) {
    return this.appel('/poste/api/dmp', { methode: 'POST', corps: { ins, oid } });
  }
  /** Poste verrouillé : URL de déverrouillage à ouvrir dans le navigateur (MIE du titulaire). */
  deverrouillage() {
    return this.appel('/poste/api/deverrouillage', { methode: 'POST' });
  }
  async quitter() {
    try {
      await this.appel('/poste/api/quitter', { methode: 'POST' });
    } catch {
      /* jeton déjà révoqué ou session terminée */
    }
  }
}

module.exports = { connecter, SessionPoste, ErreurPoste, genererPkce, ouvrirNavigateurSysteme };
