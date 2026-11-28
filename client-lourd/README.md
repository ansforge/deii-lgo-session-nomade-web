# Client lourd de démonstration (architecture mixte)

Petit client lourd (Electron) qui teste l'architecture **client lourd + navigateur + serveur** :

- l'authentification se fait **dans le navigateur système**, sur l'appli POC : Pro Santé Connect
  (e-CPS ou MIE FIDO), reprise de la session nomade avec le MIE, ou accès hors PSC ;
- l'appli POC (le serveur) renvoie un **code à usage unique** sur l'adresse locale du client
  `http://127.0.0.1:<port>/retour` (RFC 8252) ;
- le client échange ce code avec son **code_verifier PKCE** (RFC 7636) contre un **jeton poste** ;
- avec ce jeton, il appelle l'API du poste : état de la session, INSi, DMP (test d'existence).

Le client est un **poste de la session nomade**. Le verrouillage, la fin par inactivité ou durée
maximale et la déconnexion s'appliquent comme dans un navigateur. Le déverrouillage (MIE du
titulaire, même poste et même jeton) et le changement d'utilisateur (`mode=nomade`) passent par le
navigateur, en une seule action. Les jetons PSC ne quittent jamais le serveur.

## Démarrage

Prérequis : l'appli POC démarrée (`npm start` à la racine, `http://localhost:3000`). Pour INSi et le DMP,
il faut aussi le proxy EDC PSC.

```powershell
cd client-lourd
npm install                      # installe Electron (environ 100 Mo)
npm start                        # fenêtre du client lourd
# autre serveur : $env:LPS_SERVEUR = 'http://localhost:3000'; npm start
```

Mode console, sans interface (utile pour vérifier le protocole) :

```powershell
node console.js                  # connexion, état, INSi, DMP, puis le client quitte la session
node console.js --mode nomade    # changement d'utilisateur : MIE dans le navigateur
node console.js --garder         # le poste reste dans la session nomade
```

Tests du module de protocole : `npm test`. Les tests côté serveur, dont l'interopérabilité avec ce
module, sont dans `../test/clientLourd.test.js`.

## Scénario de démonstration

1. Le client affiche « Se connecter (navigateur) ». Le navigateur s'ouvre sur l'appli POC, qui propose PSC,
   la reprise par le MIE ou l'accès hors PSC.
2. Après l'authentification, l'utilisateur clique sur « Autoriser le client lourd ». Le navigateur
   affiche « Client lourd connecté ». Le client montre l'utilisateur, la session nomade et ses postes
   (le navigateur, plus « Client lourd · <nom du poste> »).
3. « Vérifier l'identité (INSi) », puis « Consulter le DMP avec cet INS ».
4. Le client reste inactif 3 minutes (valeur d'essai) pendant que le navigateur est utilisé. Il se
   verrouille. L'écran indique le titulaire de la session ; « Présenter mon MIE (navigateur) » ouvre la
   page du navigateur : un clic, un contact du MIE, et le client reprend tout seul (même jeton). Le MIE
   du titulaire déverrouille ; celui d'un collègue qui a une session nomade active fait passer le
   poste sur sa session (celle du titulaire continue ailleurs).
5. « Changer d'utilisateur » : un autre professionnel clique sur « Présenter mon MIE et autoriser le
   client lourd » dans le navigateur. Il faut qu'il ait une session nomade active, ou qu'il se
   connecte avec PSC (lien sur la même page).
6. « Se déconnecter (tous les postes) » dans le navigateur termine aussi la session du client
   (401 au prochain appel).

## Protocole (pour un portage C#, Delphi, Java…)

Toute la logique réseau est dans [src/protocole.js](src/protocole.js), sans dépendance. L'interface
Electron ne fait que l'appeler.

```text
1. verifier  = 32 octets aléatoires en base64url (43 caractères)
   challenge = BASE64URL(SHA256(verifier))      state = valeur aléatoire
2. Écoute HTTP sur 127.0.0.1, port choisi par le système (port 0)
3. Navigateur système :
   GET <serveur>/poste/connexion?redirect_uri=http://127.0.0.1:<port>/retour
       &state=<state>&code_challenge=<challenge>&code_challenge_method=S256
       &libelle=<nom du poste>[&mode=nomade]
4. Retour : GET http://127.0.0.1:<port>/retour?code=<code>&state=<state>
   (ou ?error=access_denied&state=… si l'utilisateur refuse) ; vérifier state, fermer l'écoute
5. POST <serveur>/poste/jeton   (application/x-www-form-urlencoded ou JSON)
   grant_type=authorization_code&code=<code>&code_verifier=<verifier>&redirect_uri=<même URI>
   -> 200 { "access_token": "…", "token_type": "Bearer", "expires_in": 14400, "mode": "psc" | "horsPsc" }
6. Appels avec  Authorization: Bearer <access_token>  et  Accept: application/json
   GET  /poste/api/session    état : utilisateur, mode, postes, échéances (ne compte pas comme activité)
   POST /poste/api/activite   signal d'activité de l'utilisateur (au plus toutes les 20 s)
   POST /poste/api/insi       { nomNaissance, prenom, sexe, dateNaissance, lieuNaissance }
   POST /poste/api/dmp        { ins, oid }
   POST /poste/api/deverrouillage  -> { url, expires_in } : ouvrir url dans le navigateur
                              (MIE du titulaire), puis attendre que /poste/api/session réponde 200
   POST /poste/api/quitter    le poste quitte la session (les autres postes continuent)
   401 session terminée -> se reconnecter      440 poste verrouillé -> /poste/api/deverrouillage
   503 API PSC indisponibles (hors PSC)        409 lieu d'exercice à choisir dans le navigateur
```

Règles côté serveur :
- `redirect_uri` est limité à `http://127.0.0.1` ou `http://[::1]`, avec un port libre et le chemin `/retour` ;
- le code est à usage unique et vaut 60 s ;
- PKCE S256 est obligatoire ;
- le jeton poste est opaque, gardé en mémoire sous forme d'empreinte, et vaut au plus 240 min. Il
  n'est plus accepté dès que la session nomade (ou l'accès hors PSC) se termine.

## Sécurité du client

- Le jeton reste dans le processus principal. La fenêtre (`contextIsolation`, `sandbox`, sans Node,
  CSP stricte) n'y a pas accès.
- Aucune navigation ni nouvelle fenêtre n'est autorisée dans le client. L'authentification se fait
  toujours dans le navigateur système, jamais dans une vue web intégrée (RFC 8252 §8.12).
- Le jeton n'est jamais écrit dans le journal ni sur le disque.
