# POC LPS web — INSi, DMP et ordonnance numérique via le proxy EDC PSC

Application web de démonstration (Node.js + Express, pages EJS) :

1. le professionnel s'authentifie via **Pro Santé Connect** par le **proxy EDC PSC** (flux Authorization Code) ;
2. il vérifie l'identité d'un patient sur **INSi** (DESIR, `rechercherInsAvecTraitsIdentite`) ;
3. il teste l'existence du **DMP** du patient à partir de son INS (TD0.2), et consulte une
   **ordonnance numérique** par son numéro (API PSC e-prescription, via DESIR), avec son QR code
   reconstitué, et recherche les ordonnances d'un patient (`rechercherOrdonnanceNumerique` 1.0.0, norme 07.00).

4. il crée un **compte** (login, mot de passe, RPPS), **enrôle sa MIE FIDO** dans l'appli, puis sur
   le portail PSC, et confirme cet enrôlement ; la connexion PSC est rattachée au compte par le RPPS.

5. **session nomade** : la connexion PSC d'un utilisateur qui a un compte crée une session partagée
   par ses postes ; sur un autre poste, il la reprend avec son MIE, sans code PIN ni PSC.

## Dépôts associés

| Dépôt | Branche | Rôle |
|---|---|---|
| [psc-edc-proxy-esante](https://github.com/ansforge/psc-edc-proxy-esante/tree/feature/proxy-dmp-desir-auth-appli) | `feature/proxy-dmp-desir-auth-appli` | proxy EDC PSC, **obligatoire** : la branche `main` ne suffit pas (code à usage unique, JWT de l'appli sur chaque appel, `/userinfo`, routes DMP et DESIR, `prompt=login`, session neuve pour une nouvelle connexion) |
| [deii-session-nomade-client-lourd](https://github.com/ansforge/deii-session-nomade-client-lourd) | `feature/poc-lps-web` | client lourd Electron (architecture mixte), facultatif |

### Session nomade

| Règle | Paramètre (`sessionNomade`) | Essai | Cible |
|---|---|---|---|
| Fin sur tous les postes, au plus tard | `dureeMaxMinutes` | 240 | 240 |
| Fin sur tous les postes sans activité nulle part | `inactiviteMinutes` | 5 | 30 |
| Verrouillage d'un poste inactif pendant qu'un autre poste est utilisé | `verrouillageMinutes` | 3 | 10 |
| Renouvellement des jetons PSC et API d'une session active (`/refresh` du proxy) | `rafraichissementMinutes` | 20 | 20 |

- **Renouvellement des jetons** : mesuré sur les environnements de test, l'access token PSC dure 2 min, la
  session PSC expire après **30 min sans rafraîchissement** (`refresh_expires_in` 1800 s) et au bout de 4 h ;
  les jetons d'API durent **1 h (DESIR)** et **2 h (DMP)**. Le proxy ne les renouvelle pas seul : seul
  `POST /refresh` renouvelle le jeton PSC et refait les token exchanges. Le balayage (15 s) appelle donc
  `/refresh` pour chaque session nomade active dont le dernier rafraîchissement date de plus de
  `rafraichissementMinutes` **et** qui a eu une activité depuis : la session PSC suit l'activité réelle et les
  jetons d'API sont renouvelés avant leur expiration. Sans activité, rien n'est rafraîchi (PSC expire avec la
  session nomade). Refus (4xx) : fin de la session nomade, motif « session Pro Santé Connect expirée » ;
  erreur réseau ou 5xx : nouvel essai au balayage suivant. Filet de sécurité : un `/send` en 401 déclenche
  `/refresh` puis un seul nouvel essai. Colonne `nomad_sessions.dernier_rafraichissement` (ajoutée
  automatiquement aux bases existantes).
- Base : tables `nomad_sessions` (session proxy, userinfo, lieu choisi, échéances) et `postes`.
- Reprise et déverrouillage : WebAuthn `userVerification: discouraged` (simple contact, sans PIN).
  L'appli fournit la liste des MIE acceptés (`allowCredentials`) : MIE des comptes ayant une session
  active pour la reprise ; MIE de **tous les comptes enrôlés** sur un poste verrouillé et pour
  « Changer d'utilisateur » (limitée aux sessions actives, la liste faisait attendre le navigateur sans
  réponse avec le MIE d'un professionnel non connecté). Sans liste, beaucoup de MIE exigent le PIN.
  *POC : la page reçoit les identifiants de clés des comptes concernés ; en production, préférer des clés
  découvrables ou une liste limitée à la structure.*
- Navigateur (`public/js/nomade.js`) : signal d'activité (au plus toutes les 20 s), état consulté
  toutes les 10 s, barre d'échéances, fenêtres de verrouillage, d'avertissement (1 min avant la fin)
  et de fin. Le serveur applique aussi les règles toutes les 15 s et ferme la session du proxy.
- « Quitter sur ce poste » : seul ce poste sort ; « Se déconnecter (tous les postes) » : fin partout.
- **« Changer d'utilisateur »** (barre de session, poste actif) : un autre professionnel prend le poste.
  - déjà connecté sur un autre poste : il présente son MIE, le poste passe sur sa session (le MIE décide,
    comme sur un poste verrouillé) ; celle du titulaire continue sur ses autres postes, ou reste
    reprenable avec son MIE tant qu'elle n'a pas expiré ;
  - pas encore connecté : « Se connecter avec Pro Santé Connect » (`POST /nomade/changer`) : le poste
    quitte la session du titulaire, puis connexion PSC par `/auth/login?nouvel=1`, qui demande
    `prompt=login` au proxy. Sans cela, la session SSO de PSC dans le navigateur reconnecterait le
    titulaire. Le proxy donne une session neuve à cette connexion : celle du titulaire garde ses jetons
    pour ses autres postes. La connexion normale (accueil) garde le SSO ;
  - MIE sans session active : « Pas de session nomade active pour <login> : connectez-vous d'abord avec
    Pro Santé Connect ».
  Le client lourd a son propre « Changer d'utilisateur » (navigateur, `mode=nomade`).
- **Poste verrouillé** (postes partagés, en officine par exemple) : l'écran affiche le titulaire de la
  session et un seul bouton « Présenter mon MIE ». Le MIE décide : le titulaire déverrouille le poste ;
  un autre professionnel ayant une session nomade active fait passer ce poste sur sa session (celle du
  titulaire continue sur ses autres postes) ; un MIE sans session active reçoit « Pas de session nomade
  active pour <login> : connectez-vous d'abord avec Pro Santé Connect ». « Quitter ce poste » reste possible ; la déconnexion de toute la session ne l'est plus depuis
  un poste verrouillé (un collègue ne peut pas couper la session du titulaire). Même règle pour le
  client lourd (`/poste/deverrouiller`, le jeton du client suit le poste).

**Tester** avec deux navigateurs (ex. Edge et Chrome, ou une fenêtre InPrivate) : chacun a ses
cookies et joue le rôle d'un poste.

### Comptes et MIE FIDO

- Base SQLite `data/lps-poc.db` (module `node:sqlite`, Node ≥ 22.13) : comptes et clés FIDO.
- Mots de passe : empreinte scrypt salée ; 5 échecs par login bloquent 5 minutes.
- Mot de passe oublié (administration locale, l'appli peut rester démarrée) : compte, RPPS et MIE
  enrôlés sont conservés.

  ```powershell
  node scripts/mot-de-passe.js            # liste des comptes (login, RPPS, nom)
  node scripts/mot-de-passe.js <login>    # nouveau mot de passe, saisi deux fois sans écho (12 caractères au moins)
  ```
- WebAuthn (`@simplewebauthn/server`) : clé externe (`cross-platform`), découvrable si possible,
  `userHandle` = identifiant national (8 + RPPS). `rpId` = domaine de l'appli (`localhost` en local).
- La MIE porte deux credentials distincts (appli et PSC) : l'enrôlement PSC est **déclaratif**.
- Connexion PSC : le compte est retrouvé par le RPPS (`SubjectNameID` = 8 + RPPS). Si un compte
  ouvert par mot de passe a un autre RPPS, il est déconnecté et un bandeau l'indique.

### Accès hors Pro Santé Connect (PSC indisponible)

- Accueil, carte « Pro Santé Connect indisponible ? » : authentification par le MIE enrôlé dans l'appli,
  **avec son code PIN** (`userVerification: required` par défaut, deux facteurs puisque PSC
  n'authentifie pas l'utilisateur). Login facultatif : sans login, le MIE propose ses clés découvrables.
- Session de l'appli seule, **sans session du proxy** : compte, MIE et écran patient (saisie) restent
  accessibles ; INSi et DMP sont désactivés (503 si appelés). Bandeau et pastille « hors PSC ».
- Fin après inactivité (`accesHorsPsc.inactiviteMinutes`, par défaut celle de la session nomade) ou
  durée maximale (240 min). Pas de session nomade : chaque poste s'authentifie avec son MIE.
- Dès que PSC est disponible : « S'identifier avec Pro Santé Connect » remplace l'accès hors PSC par
  une session normale (compte retrouvé par le RPPS, session nomade créée).
- Configuration : section `accesHorsPsc` (`actif`, `userVerification`, `dureeMaxMinutes`, `inactiviteMinutes`).

### Ordonnance numérique (appli web)

- Page patient, carte « Ordonnance numérique » : **numéro de prescription** (prérempli par
  `patientParDefaut.numeroPrescription`) et **numéro AM** du professionnel qui consulte (identifiant de
  facturation, 9 chiffres), **à saisir** car absent de la userinfo PSC ; il est mémorisé pour la session.
  Le libellé suit la profession de la userinfo : « Numéro AM du prescripteur (le vôtre) » pour un
  prescripteur, « Votre numéro AM d'exécutant » pour un pharmacien (ORDONUM-MP-001 § 7.4 : AM du PS qui
  consulte, identique à `identifiantFacturation` de l'assertion).
- **Ce que contient le QR code** de l'ordonnance papier (code 2D) : l'identifiant de l'ordonnance (`D.ID`),
  le patient (`D.P`) et le prescripteur (`D.M` : RPPS, AM). Le pharmacien consulte avec l'identifiant et
  **son propre** AM ; l'AM du prescripteur lu dans le QR code ne sert qu'à l'exécution
  (`executerEPrescription`, bloc `PRESCRIPTEUR`, à côté du bloc `EXECUTANT`), non réalisée par le POC.
- Requête SOAP `consulterEPrescription` (`SE_CONSEPRESCR`, norme 04.00, action
  `urn:serviceaccueileprescription:1.2.1:consulterEPrescription`) : `ContexteLPS`, assertion SAML
  (`NameID` = identifiant national, attribut `identifiantFacturation` = numéro AM), numéro de
  prescription, acteur de santé (numéro AM et RPPS).
- Envoyée sur la route DESIR du proxy (`proxy.routes.ePrescription`, par défaut celle d'INSi,
  `/send/desir`) : DESIR aiguille selon l'action SOAP.
- Réponse `SE_ARCONSEPRESCR` présentée de façon structurée : prescription, lignes prescrites
  (médicament, dispositif médical…), prescripteur, patient (complété par les délivrances : nom, NIR,
  régime), délivrances de la plus récente à la plus ancienne (celles faites avec votre numéro AM sont
  surlignées), détail aplati, requête et réponse brutes.
- **QR code reconstitué** : la réponse ne contient pas le QR code ; l'appli le reconstitue au format du
  code 2D (SEL-SFG-024, SEL-SFG-026 annexes 2 et 4) : JSON compact
  `{"S":{"V":2},"D":{"ID","P":{"N","P","D"},"M":{"RPPS","AM"}}}`, QR ISO/IEC 18004, correction M, mode
  binaire UTF-8, version ≤ 13 (bibliothèque `qrcode`, `src/soap/code2d.js`). Le nom du patient n'étant
  connu qu'après une délivrance, le QR code n'est pas reconstituable pour une ordonnance non exécutée.
  Test de relecture par `jsqr`.
- **Recherche des ordonnances** (`POST /eprescription/recherche`, `src/soap/recherchePrescription.js`) :
  critères : type et sous-type, patient (NIR de l'ouvrant droit + date de naissance + rang, **ou**
  matricule INS), une période de 60 jours au plus, numéro AM du prescripteur. Les résultats (30 au plus)
  renvoient vers la consultation. Le champ « Service » du formulaire choisit l'opération (défaut :
  `lps.ePrescription.serviceRecherche`) :

  | Service | Requête | Serveur de test (authentification PSC) |
  |---|---|---|
  | `ordonum07` (**défaut**) : `rechercherOrdonnanceNumerique` 1.0.0, conforme à ORDONUM-MP-001 v01.00.00 | `SE_RECHORDONUM`, norme `07.00`, `PRESCRIPTEUR` : AM, RPPS, `Specialite`, `Role` = « Prescripteur » ; assertion avec `gipProfessionCode` | **fonctionne** : ER-AM06RE-03 « Aucun résultat » ou liste |
  | `eprescr` : `rechercherEPrescription` 1.2.1 du service d'accueil (comme `consulterEPrescription`) | `SE_RECHEPRESCR`, sans version de norme, spécialité ni rôle (exemple officiel GIE) | **fonctionne** : ER-AM06-03 « Aucun résultat » ou liste |
  | `ordonum` : `rechercherOrdonnanceNumerique` 1.0.0 comme l'exemple GIE 2024 (assertion CPS) | `SE_RECHORDONUM`, sans version de norme, spécialité ni rôle | ER-AMQZRE-36 « Les critères de recherche sont incomplets » |

  **Avec Pro Santé Connect, le service 1.0.0 exige à la fois** le rôle « Prescripteur » (avec la norme 07.00
  et la spécialité, RG_EP750) **et** l'attribut `gipProfessionCode` dans l'assertion (SEL-DT-023,
  ORDONUM-MP-001 § 10.2) : la carte CPS fournit la profession par son certificat, l'assertion PSC non signée
  doit la porter. Essais qui ont mené à ce résultat :

  | Rôle | `gipProfessionCode` | Réponse |
  |---|---|---|
  | absent | absent ou présent | ER-AMQZRE-36 « Les critères de recherche sont incomplets » |
  | `Prescripteur`, `PRESCRIPTEUR`, `P`, `T` | absent | ER-AMQZRE-54 « la donnée <valeur> n'est pas conforme au format attendu » |
  | `Prescripteur` | présent (`10`) | **ER-AM06RE-03 « Aucun résultat »** : requête acceptée |

  Le rôle (prérempli à « Prescripteur », `lps.ePrescription.role`) et la case « gipProfessionCode » (cochée
  par défaut) restent modifiables dans le formulaire.
- **Assertion PS (Pro Santé Connect)** de la recherche, selon le cadre d'interopérabilité TLSi AMO 1.2.3 :
  assertion non signée, `NameID NameQualifier="PSC"`, attributs `identifiantFacturation` (identique à l'AM
  du bloc prescripteur, SEL-MP-031), `codeSpecialiteAMO`, `secteurActivite`, `codeModeExercice` (mode
  d'exercice de l'activité choisie, obligatoire quand la userinfo contient plusieurs activités) et
  `gipProfessionCode` (code profession de la userinfo, obligatoire avec PSC). Pas de
  `ContexteBAM` (non utilisé par ce service). Le numéro AM est prérempli par `professionnels.<id>.identifiantFacturation`.
- **Numéro AM et droits** : le serveur déduit la profession du numéro AM (`identifiantFacturation`) ;
  avec l'AM d'un pharmacien (002044576 dans le jeu de test), la recherche renvoie ER-AMQZ-55 « Vous n'êtes
  pas autorisé à rechercher la prescription de type PRODUITS_SANTE ». Il faut l'AM du médecin connecté
  (le serveur de test accepte aussi l'AM d'un autre médecin de test, par exemple 001095272). Avant le DCE,
  un prescripteur ne trouve que ses propres ordonnances et celles de ses remplaçants.
- **Numéros AM reconnus par l'environnement de test** : le serveur déduit la catégorie du professionnel
  de son numéro AM à partir de son propre référentiel. Un AM absent de ce référentiel, même valide (par
  exemple celui d'une identité pharmacien PSC de test), renvoie ER-AMQZ-10 « la catégorie associée au
  numéro AM/finess … n'a pas pu être déterminée ». Le serveur ne vérifie pas en revanche que l'AM
  correspond au RPPS connecté. Pour les tests, utiliser les AM du jeu de test GIE SESAM-Vitale : `002044576`
  (pharmacien), `001016922` ou `001095272` (médecins). Pour utiliser les AM réels des identités de test
  PSC, il faut les faire enregistrer par le CNDA ou le GIE SESAM-Vitale.
- **Recherche réservée aux prescripteurs** (RG_EP750 : « la recherche se fait toujours en tant que
  Prescripteur ») : avec le rôle `Executant`, le serveur répond ER-AMQZRE-54. Pour un pharmacien
  (profession `21` dans la userinfo), le formulaire de recherche est remplacé par un renvoi vers la
  consultation par numéro, et `POST /patient/eprescription/recherche` est refusé (403) sans appel à
  l'Assurance Maladie.
- Désactivée en accès hors PSC ; non proposée dans le client lourd.

### Client lourd (architecture mixte navigateur + client lourd + serveur)

Un client lourd de démonstration (Electron) est fourni dans un dépôt séparé : [deii-session-nomade-client-lourd](https://github.com/ansforge/deii-session-nomade-client-lourd).
L'authentification (PSC, MIE de la session nomade, accès hors PSC) se fait **dans le navigateur
système** ; le client reçoit un code sur son adresse locale `127.0.0.1` et l'échange avec PKCE contre
un **jeton poste**. Le client devient un **poste de la session nomade** (mode « client ») : verrouillage,
inactivité, durée maximale et fin de session s'appliquent comme pour un navigateur. Les jetons PSC
restent sur le serveur.

- `GET /poste/connexion` : ouverte par le client (`redirect_uri` loopback, `state`, `code_challenge` S256,
  `libelle`, `mode=nomade` pour changer d'utilisateur), puis `/poste/autoriser` :
  authentification si besoin et consentement ; redirection vers `http://127.0.0.1:<port>/retour?code=…&state=…`.
  En `mode=nomade`, une seule action : « Présenter mon MIE et autoriser le client lourd ».
- `POST /poste/jeton` : `code` + `code_verifier` + `redirect_uri` → `access_token` (Bearer, opaque).
- `/poste/api/*` (jeton Bearer, JSON) : `session`, `activite`, `insi`, `dmp` (TD0.2), `deverrouillage`, `quitter`.
  401 : session terminée ; 440 : poste verrouillé ; 503 : hors PSC ; 409 : lieu d'exercice à choisir.
- Déverrouillage **sur place** : `POST /poste/api/deverrouillage` (permis sur un poste verrouillé) renvoie
  l'URL `/poste/deverrouiller?demande=…` (2 min, usage unique), ouverte par le client dans le navigateur.
  Un seul bouton « Présenter mon MIE » : le MIE décide (titulaire : déverrouillage ; collègue connecté
  ailleurs : le poste passe sur sa session ; MIE sans session : message « Pas de session nomade active »).
  Même poste, même jeton : le client reprend dès qu'il voit la session active.
- Code à usage unique (60 s), redirect_uri limité à `127.0.0.1` / `[::1]` et au chemin déclaré,
  jetons gardés en mémoire (empreinte SHA-256) : un redémarrage de l'appli impose de reconnecter le client.
- Configuration : section `clientLourd` (`actif`, `cheminsRetour`, `codeSecondes`, `jetonDureeMaxMinutes`).

## Démarrage en local

Prérequis : Node.js 22 ou plus, et le proxy EDC PSC de la branche
[`feature/proxy-dmp-desir-auth-appli`](https://github.com/ansforge/psc-edc-proxy-esante/tree/feature/proxy-dmp-desir-auth-appli)
compilé et démarré sur `http://localhost:8080` (`mvn -B package "-Dlicense.skip=true"`, puis `start-proxy.ps1`), avec
l'appli déclarée dans sa configuration : `proxy-auth.applications.lps-poc-web`, clé publique `config/app-key.pub.pem`
(voir « Authentification de l'appli auprès du proxy »).

```powershell
copy config\config.example.yml config\config.yml   # puis adapter (sessionSecret, client_id, LPS…)
npm install
npm start          # ou .\start-app.ps1
```

Ouvrir `http://localhost:3000`.

Tests unitaires (construction et lecture des messages SOAP) : `npm test`.

## Docker

**Déploiement complet (proxy + appli)** à partir des images publiées sur `ghcr.io` : voir
[deploiement/README.md](deploiement/README.md) (configuration et certificats montés en volume, clé de l'appli,
points d'attention : client PSC propre à chaque déploiement, HTTPS obligatoire pour WebAuthn hors `localhost`,
une seule instance du proxy).

```bash
cd deploiement
docker compose up -d     # après avoir préparé deploiement/config/
```

**Appli seule, construite localement**, avec le proxy lancé sur le poste : `docker compose up --build` à la
racine. `config/config.yml` est monté en volume ; le conteneur joint le proxy par
`http://host.docker.internal:8080` (variable `PROXY_URL`) et le navigateur par `http://localhost:8080`.

La CI (GitHub Actions) exécute les tests, construit et publie l'image à chaque push sur une branche, et
démarre `deploiement/docker-compose.yml` avec une configuration factice pour vérifier que les deux services
répondent.

## Fonctionnement

```
Navigateur ──► appli /auth/login ──302──► proxy /authorize ──► PSC ──► proxy /callback
                                                              (token exchanges DMP, DESIR)
Navigateur ◄──302── proxy : <appli>/auth/psc-retour?proxy_session_id=…&national_id=…
appli ──► proxy GET /userinfo            (cookie proxy_session_id=<id>)
appli ──► proxy POST /send/desir         (SOAP INSi, ordonnance numérique)
appli ──► proxy POST /send/dmp/patients  (SOAP DMP TD0.2)
```

- Le serveur de l'appli garde l'identifiant de session du proxy ; le navigateur ne détient que le cookie `lps.sid` de l'appli.
- Les requêtes SOAP sont construites à partir de trois sources :
  - la **userinfo PSC** (identifiant national, profession, spécialité, secteur et structure de l'activité choisie) ;
  - la **saisie** (traits d'identité du patient, INS ; numéro de prescription et numéro AM pour l'ordonnance numérique) ;
  - la **configuration** (données du LPS, `identifiantFacturation` et `codeSpecialiteAMO` par professionnel).
- La page **Contexte** montre les valeurs injectées dans les assertions SAML et la userinfo brute.
- Chaque résultat affiche la requête envoyée et la réponse brute.

| Fichier | Rôle |
|---|---|
| `src/proxyClient.js` | appels au proxy (`/authorize`, `/userinfo`, `/refresh`, `/send/...`, `/disconnect`) |
| `src/psc/professionnel.js` | userinfo PSC → contexte du professionnel |
| `src/soap/insi.js` | requête et réponse INSi |
| `src/soap/dmp.js` | assertion VIHF, requête et réponse DMP TD0.2 |
| `src/soap/eprescription.js` | requête et lecture de la réponse ordonnance numérique |
| `src/soap/code2d.js` | reconstitution du QR code (code 2D) de l'ordonnance |
| `src/soap/recherchePrescription.js` | requête et lecture de la recherche d'ordonnances |
| `config/config.example.yml` | modèle de configuration |

## Authentification de l'appli auprès du proxy

Avec `proxy.appId` (`lps-poc-web`), le proxy ne renvoie plus l'identifiant de session dans l'URL :

```
Navigateur ◄──302── proxy : <appli>/auth/psc-retour?code=…&state=…
appli : vérifie le state, puis
appli ──► proxy POST /session/exchange  code + JWT signé (ES256, RFC 7523)
proxy ──► appli : {"proxy_session_id": "…"}
```

- La clé privée `config/app-key.pem` est générée au premier démarrage et n'est pas suivie par Git.
- La clé publique `config/app-key.pub.pem` est à déclarer dans le proxy (`proxy-auth.applications.lps-poc-web`).
- Le code est valable 30 s, à usage unique et lié à l'appli. Un code intercepté ne peut pas être échangé sans la clé privée.
- L'identifiant de session reste la clé de la session entre l'appli et le proxy (cookie `proxy_session_id`), mais il ne transite plus par le navigateur.
- Chaque appel au proxy (`/userinfo`, `/send/...`, `/refresh`, `/disconnect`) porte en plus l'en-tête `Client-Assertion` : un JWT neuf signé par l'appli. Le proxy l'exige pour les sessions ouvertes par l'appli : un identifiant de session volé est inutilisable sans la clé privée.

Limites (POC) :

- Session nomade : la reprise propose les identifiants des MIE des sessions actives (voir plus haut).
