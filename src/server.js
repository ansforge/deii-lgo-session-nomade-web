import './horodatage.js'; // en premier : horodate tous les journaux de la console
import path from 'node:path';
import express from 'express';
import session from 'express-session';
import { loadConfig, ROOT } from './config.js';
import { ProxyClient, ProxyError } from './proxyClient.js';
import { authRouter } from './routes/auth.js';
import { patientRouter, contexteRouter } from './routes/patient.js';
import { contexteProfessionnel, listActivites } from './psc/professionnel.js';
import { openDb } from './db.js';
import { Comptes } from './comptes.js';
import { Fido } from './fido.js';
import { compteRouter, fidoRouter } from './routes/compte.js';
import { SessionsNomades } from './nomade.js';
import { CleApplication } from './cleApplication.js';
import { nomadeMiddleware, nomadeRouter, verrouGate } from './routes/nomade.js';
import { AccesHorsPsc } from './horsPsc.js';
import { adminRouter } from './routes/admin.js';
import { horsPscMiddleware, horsPscRouter } from './routes/horsPsc.js';
import { ClientsLourds } from './clientLourd.js';
import { jetonPosteMiddleware, retourDemandePoste, posteRouter } from './routes/poste.js';
import { ConfianceIgcSante } from './mss/tls.js';
import { Messagerie } from './mss/messagerie.js';
import { mssRouter, mssApi, ReglagesMss } from './routes/mss.js';

const cfg = loadConfig();
const proxy = new ProxyClient(cfg);
// Authentification de l'appli auprès du proxy (code à usage unique + JWT signé)
const cleApplication = cfg.proxy.appId
  ? new CleApplication(path.resolve(ROOT, cfg.proxy.cleApplication || 'config/app-key.pem'))
  : null;
if (cleApplication) proxy.setCleApplication(cleApplication);
const db = openDb(path.resolve(ROOT, cfg.app.dataDir || 'data', 'lps-poc.db'));
const comptes = new Comptes(db);
const fido = new Fido(db, cfg);
const nomade = new SessionsNomades(db, cfg, { proxy });
const accesHorsPsc = new AccesHorsPsc(cfg, { db });
const clientsLourds = new ClientsLourds(cfg);
// Messagerie MSSanté (API LPS) : IMAP/SMTP depuis ce serveur avec l'access token PSC de la session
const messagerie = new Messagerie(cfg, {
  proxy,
  confiance: new ConfianceIgcSante({
    dossier: path.resolve(ROOT, cfg.app.dataDir || 'data', 'mss-crl'),
    rafraichissementHeures: cfg.mss?.crlRafraichissementHeures ?? 6,
  }),
});
// Session du proxy fermée (fin de session nomade, déconnexion, session PSC expirée) : connexion IMAP fermée
proxy.surDeconnexion((proxySessionId) => messagerie.fermer(proxySessionId));
const reglagesMss = new ReglagesMss(db);
const app = express();

app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'views'));
app.disable('x-powered-by');
app.use(express.static(path.join(ROOT, 'public')));
app.use(express.urlencoded({ extended: false }));

// Client lourd : jeton poste (Bearer) sur /poste/api/*, à la place du cookie de session
app.use(jetonPosteMiddleware(clientsLourds));

app.use(
  session({
    name: 'lps.sid',
    secret: cfg.app.sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: cfg.app.publicUrl.startsWith('https://') },
  })
);

// Session nomade : recharge la session partagée, applique fin / verrouillage, note l'activité
app.use(nomadeMiddleware(nomade, cfg));
// Accès hors PSC (clé de sécurité) : fin après inactivité ou durée maximale
app.use(horsPscMiddleware(accesHorsPsc));

// Données communes aux vues
app.use((req, res, next) => {
  const ui = req.session.userinfo;
  res.locals.connecte = Boolean(req.session.proxySessionId && ui);
  res.locals.pro = res.locals.connecte ? contexteProfessionnel(ui, req.session.choixActivite, cfg) : null;
  res.locals.lieux = res.locals.connecte ? listActivites(ui) : [];
  res.locals.choixLieuRequis = res.locals.connecte && Boolean(req.session.choixLieuRequis);
  res.locals.choixActivite = req.session.choixActivite || {};
  res.locals.cheminActuel = req.method === 'GET' ? req.originalUrl : '/';
  res.locals.cfg = { proxyUrl: cfg.proxy.publicUrl, clientId: cfg.proxy.clientId };
  res.locals.compte = req.session.compteId ? comptes.parId(req.session.compteId) : null;
  if (req.session.compteId && !res.locals.compte) delete req.session.compteId; // compte supprimé de la base
  res.locals.alerteCompte = req.session.alerteCompte || null;
  res.locals.nomade ||= null;
  res.locals.nomadeTermine = req.session.nomadeTermine || null;
  res.locals.horsPsc ||= null;
  res.locals.horsPscTermine = req.session.horsPscTermine || null;
  res.locals.horsPscActif = accesHorsPsc.actif;
  res.locals.messagerieActive = messagerie.actif;
  next();
});
app.use(verrouGate);

app.use(retourDemandePoste(clientsLourds));
app.get('/', (req, res) => res.render('index'));
app.use('/auth', authRouter({ cfg, proxy, comptes, nomade }));
app.use('/compte', compteRouter({ cfg, comptes, fido }));
app.use('/fido', fidoRouter({ comptes, fido }));
app.use('/nomade', nomadeRouter({ cfg, comptes, fido, nomade }));
app.use('/admin', adminRouter({ comptes, acces: accesHorsPsc }));
app.use('/hors-psc', horsPscRouter({ comptes, fido, acces: accesHorsPsc }));
app.use('/patient', patientRouter({ cfg, proxy }));
app.use('/contexte', contexteRouter({ cfg, nomade }));
app.use('/messagerie', mssRouter({ cfg, messagerie, reglages: reglagesMss }));
app.use(
  '/poste',
  posteRouter({ cfg, clients: clientsLourds, nomade, proxy, acces: accesHorsPsc, fido, comptes, mss: mssApi({ cfg, messagerie, reglages: reglagesMss }) })
);

// Fins de session (et fermeture de la session du proxy) même sans requête des postes
// et renouvellement des jetons (PSC, API) des sessions actives
setInterval(() => {
  nomade.balayer();
  clientsLourds.purger();
  nomade.rafraichir().catch((e) => console.warn('[nomade] rafraîchissement :', e.message));
}, 15000).unref();

app.use((req, res) => res.status(404).render('error', { titre: 'Page introuvable', message: req.path }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error('[erreur]', err.message);
  let message = err.message;
  if (err instanceof ProxyError && err.response?.status === 401) {
    message = 'La session du proxy a expiré ou est inconnue : reconnectez-vous via Pro Santé Connect.';
  } else if (err.name === 'TimeoutError') {
    message = `Pas de réponse du proxy (${cfg.proxy.url}) dans le délai imparti.`;
  } else if (err.cause?.code === 'ECONNREFUSED') {
    message = `Proxy injoignable à ${cfg.proxy.url} : est-il démarré ?`;
  }
  res.status(500).render('error', { titre: 'Erreur', message });
});

app.listen(cfg.app.port, () => {
  console.log(`POC LPS web : ${cfg.app.publicUrl} (proxy : ${cfg.proxy.url}, client_id : ${cfg.proxy.clientId})`);
  console.log(`FIDO : rpId ${fido.rp.id}, origine ${fido.rp.origin}`);
  if (cleApplication) {
    console.log(
      `Authentification auprès du proxy : appId ${cfg.proxy.appId}, code à usage unique + JWT signé ES256` +
        (cleApplication.creee ? ' (nouvelle clé générée)' : '')
    );
    console.log(`  clé publique à déclarer dans le proxy : ${cleApplication.fichierPublic}`);
  } else {
    console.log('Authentification auprès du proxy : désactivée (proxy.appId absent) : proxy_session_id dans l\'URL');
  }
  console.log(
    `Session nomade : durée max ${nomade.dureeMaxMs / 60000} min, fin après ${nomade.inactiviteMs / 60000} min d'inactivité, ` +
      `verrouillage d'un poste après ${nomade.verrouillageMs / 60000} min, ` +
      `jetons PSC et API renouvelés toutes les ${nomade.rafraichissementMs / 60000} min si activité`
  );
  console.log(
    !accesHorsPsc.autorise
      ? 'Accès hors PSC : retiré par la configuration (accesHorsPsc.actif: false)'
      : `Accès hors PSC (clé de sécurité, userVerification ${accesHorsPsc.userVerification}) : ` +
          `${accesHorsPsc.actif ? 'ACTIVÉ' : 'désactivé'} par l'administrateur (page /admin) ; durée max ${accesHorsPsc.dureeMaxMs / 60000} min, ` +
          `fin après ${accesHorsPsc.inactiviteMs / 60000} min d'inactivité, sans les API PSC`
  );
  console.log(
    !messagerie.actif
      ? 'Messagerie MSSanté : désactivée (mss.actif: false)'
      : `Messagerie MSSanté : BAL <identifiant national>@${messagerie.domaine || '(mss.domaine absent)'}, serveurs par DNS (SRV), ` +
          `TLS IGC Santé + CRL, XOAUTH2 avec l'access token PSC (/psc/access-token du proxy), X-MSS-NIL ${messagerie.nil || 'ABSENT (envoi refusé)'}`
  );
  console.log(
    clientsLourds.actif
      ? `Client lourd : ${cfg.app.publicUrl}/poste/connexion (retour http://127.0.0.1:<port>${clientsLourds.chemins[0]}, PKCE S256)`
      : 'Client lourd : désactivé'
  );
});
