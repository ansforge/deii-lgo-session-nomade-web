# POC LPS web — INSi, DMP et ordonnance numérique via le proxy EDC PSC

Application web de démonstration (Node.js + Express, pages EJS) :

1. le professionnel s'authentifie via **Pro Santé Connect** par le **proxy EDC PSC** (flux Authorization Code) ;
2. il vérifie l'identité d'un patient sur **INSi** (DESIR, `rechercherInsAvecTraitsIdentite`) ;
3. il teste l'existence du **DMP** du patient à partir de son INS (TD0.2), et consulte une
   **ordonnance numérique** par son numéro (API PSC e-prescription, via DESIR), avec son QR code
   reconstitué, et recherche les ordonnances d'un patient (`rechercherOrdonnanceNumerique` 1.0.0, norme 07.00).

4. il crée un **compte** (login, mot de passe, RPPS), **enrôle sa clé de sécurité FIDO** dans l'appli (une
   seule par compte), puis sur le portail PSC, et confirme cet enrôlement ; la connexion PSC est rattachée
   au compte par le RPPS.

5. **session nomade** : la connexion PSC d'un utilisateur qui a un compte crée une session partagée
   par ses postes ; sur un autre poste, il la reprend avec sa clé de sécurité, sans code PIN ni PSC.

6. **messagerie MSSanté** (BAL personnelle) par l'API LPS MSSanté : le serveur de l'appli fait l'IMAP et le
   SMTP avec l'access token PSC de la session ; testée avec l'outil MOTCO2 de l'ANS.

Libellés de l'interface : « clé de sécurité » (anciennement « MIE », moyen d'identification électronique) ;
les noms dans le code (`presenterMie`…) sont inchangés.

## Dépôts associés

| Dépôt | Branche | Rôle |
|---|---|---|
| [psc-edc-proxy-esante](https://github.com/ansforge/psc-edc-proxy-esante/tree/feature/proxy-dmp-desir-auth-appli) | `feature/proxy-dmp-desir-auth-appli` | proxy EDC PSC, **obligatoire** : la branche `main` ne suffit pas (code à usage unique, JWT de l'appli sur chaque appel, `/userinfo`, `/psc/access-token` pour la messagerie MSSanté, routes DMP et DESIR, `prompt=login`, session neuve pour une nouvelle connexion) |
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
  L'appli fournit la liste des clés acceptées (`allowCredentials`) : clés de **tous les comptes enrôlés**
  (bouton unique, poste verrouillé, « Changer d'utilisateur ») ; une liste limitée aux sessions actives
  ferait attendre le navigateur sans réponse avec la clé d'un professionnel non connecté. Sans liste,
  beaucoup de clés exigent le PIN.
- **Bouton unique « Me connecter avec ma clé de sécurité »** (accueil, page de connexion du client lourd,
  fenêtre « Changer d'utilisateur ») : la clé identifie le compte, sans code PIN (`/nomade/connexion`).
  - session nomade en cours : ce poste la rejoint ;
  - pas de session en cours : connexion Pro Santé Connect (la clé est redemandée par PSC, avec son PIN :
    l'appli et PSC ont chacun leur credential sur la clé) ;
  - clé inconnue de l'appli (enrôlée seulement sur PSC) ou demande annulée : le navigateur attend sans
    réponse (annulation ou délai) ; un message indique que la connexion PSC reste possible, mais pas la
    reprise de session nomade tant que la clé n'est pas enrôlée dans l'appli, avec le bouton Pro Santé Connect.
  - lien discret « Pas de clé de sécurité ? Se connecter avec l'e-CPS (Pro Santé Connect) ».
  *POC : la page reçoit les identifiants de clés des comptes concernés ; en production, préférer des clés
  découvrables ou une liste limitée à la structure.*
- Navigateur (`public/js/nomade.js`) : signal d'activité (au plus toutes les 20 s), état consulté
  toutes les 10 s, barre d'échéances, fenêtres de verrouillage, d'avertissement (1 min avant la fin)
  et de fin. Le serveur applique aussi les règles toutes les 15 s et ferme la session du proxy.
- « Quitter sur ce poste » : seul ce poste sort ; « Se déconnecter (tous les postes) » : fin partout.
- **« Changer d'utilisateur »** (barre de session, poste actif) : un autre professionnel prend le poste,
  avec le bouton unique « Me connecter avec ma clé de sécurité » :
  - déjà connecté sur un autre poste : le poste passe sur sa session (la clé décide, comme sur un poste
    verrouillé) ; celle du titulaire continue sur ses autres postes, ou reste reprenable avec sa clé
    tant qu'elle n'a pas expiré ;
  - pas de session en cours : connexion PSC automatique (`POST /nomade/changer`) : le poste quitte la
    session du titulaire, puis connexion PSC par `/auth/login?nouvel=1`, qui demande `prompt=login` au
    proxy. Sans cela, la session SSO de PSC dans le navigateur reconnecterait le titulaire. Le proxy donne
    une session neuve à cette connexion : celle du titulaire garde ses jetons pour ses autres postes. La
    connexion normale (accueil) garde le SSO ;
  - clé inconnue de l'appli : message et bouton Pro Santé Connect (même parcours) ; lien discret e-CPS.
  Le client lourd a son propre « Changer d'utilisateur » (navigateur, `mode=nomade`), proposé aussi sur
  son écran de poste verrouillé.
- **Poste verrouillé** (postes partagés, en officine par exemple) : l'écran affiche le titulaire de la
  session et un seul bouton « Présenter ma clé de sécurité ». La clé décide : le titulaire déverrouille le
  poste ; un autre professionnel ayant une session nomade active fait passer ce poste sur sa session (celle
  du titulaire continue sur ses autres postes) ; une clé sans session active reçoit « Pas de session nomade
  active pour <login> : connectez-vous d'abord avec Pro Santé Connect ». « Quitter ce poste » reste
  possible ; la déconnexion de toute la session ne l'est plus depuis
  un poste verrouillé (un collègue ne peut pas couper la session du titulaire). Même règle pour le
  client lourd (`/poste/deverrouiller`, le jeton du client suit le poste).

**Tester** avec deux navigateurs (ex. Edge et Chrome, ou une fenêtre InPrivate) : chacun a ses
cookies et joue le rôle d'un poste.

### Comptes et clés de sécurité FIDO

- Base SQLite `data/lps-poc.db` (module `node:sqlite`, Node ≥ 22.13) : comptes et clés FIDO.
- Mots de passe : empreinte scrypt salée ; 5 échecs par login bloquent 5 minutes.
- Mot de passe oublié (administration locale, l'appli peut rester démarrée) : compte, RPPS, clé de
  sécurité et rôle administrateur sont conservés.

  ```powershell
  node scripts/mot-de-passe.js            # liste des comptes (login, RPPS, nom)
  node scripts/mot-de-passe.js <login>    # nouveau mot de passe, saisi deux fois sans écho (12 caractères au moins)
  ```
- WebAuthn (`@simplewebauthn/server`) : clé externe (`cross-platform`), découvrable si possible,
  `userHandle` = identifiant national (8 + RPPS). `rpId` = domaine de l'appli (`localhost` en local).
- **Une seule clé de sécurité par compte** : pour en enrôler une autre, supprimer d'abord celle enrôlée
  (écran « Mon compte » et contrôle du serveur, 409).
- La clé porte deux credentials distincts (appli et PSC) : l'enrôlement PSC est **déclaratif**. Le
  bouton « Ouvrir le portail PSC » mène à `psc.portailEnrolementUrl`
  (BAS : `https://wallet.bas.psc.esante.gouv.fr/enroll/start`) ; la dernière étape propose « Me connecter
  avec ma clé de sécurité » (connexion Pro Santé Connect).
- Connexion PSC : le compte est retrouvé par le RPPS (`SubjectNameID` = 8 + RPPS). Si un compte
  ouvert par mot de passe a un autre RPPS, il est déconnecté et un bandeau l'indique.

### Accès hors Pro Santé Connect (PSC indisponible), activé par un administrateur

- **Désactivé par défaut** : un administrateur l'active quand PSC est inaccessible, et le désactive dès
  que PSC revient (page **Administration**, `/admin`). L'état est enregistré en base (table `parametres`,
  avec l'auteur et la date) et survit au redémarrage ; chaque changement est journalisé.
- Rôle administrateur attribué sur le serveur (pas d'écran pour l'attribuer) ; l'administrateur se
  connecte par login et mot de passe, ce qui fonctionne sans PSC :

  ```powershell
  node scripts/admin.js                    # comptes et rôle
  node scripts/admin.js <login>            # donne le rôle administrateur
  node scripts/admin.js <login> --retirer  # retire le rôle
  ```
- Désactivation : le bouton disparaît (accueil, connexion du client lourd), `/hors-psc` répond 404 et les
  sessions hors PSC en cours (navigateur et client lourd) se terminent à leur prochaine requête, motif
  « accès hors PSC désactivé par l'administrateur ».
- Accueil, « Accès hors PSC avec ma clé de sécurité » : authentification par la clé enrôlée dans l'appli,
  **avec son code PIN** (`userVerification: required` par défaut, deux facteurs puisque PSC
  n'authentifie pas l'utilisateur). Login facultatif : sans login, la clé propose ses clés découvrables.
- Session de l'appli seule, **sans session du proxy** : compte, clé de sécurité et écran patient (saisie) restent
  accessibles ; INSi et DMP sont désactivés (503 si appelés). Bandeau et pastille « hors PSC ».
- Fin après inactivité (`accesHorsPsc.inactiviteMinutes`, par défaut celle de la session nomade) ou
  durée maximale (240 min). Pas de session nomade : chaque poste s'authentifie avec sa clé de sécurité.
- Dès que PSC est disponible : « S'identifier avec Pro Santé Connect » remplace l'accès hors PSC par
  une session normale (compte retrouvé par le RPPS, session nomade créée).
- Configuration : section `accesHorsPsc` (`actif` : `false` retire la fonctionnalité, `true` la rend
  activable par un administrateur ; `userVerification`, `dureeMaxMinutes`, `inactiviteMinutes`).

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

### Messagerie MSSanté (API LPS MSSanté, BAL personnelle)

Menu **Messagerie** (navigateur) et onglet **Messagerie MSSanté** du client lourd : dossiers, liste, lecture,
pièces jointes, rédaction et envoi depuis la BAL personnelle du professionnel connecté avec PSC.

```
navigateur ─┐                         ┌─ POST /psc/access-token (JWT de l'appli) ─> proxy EDC PSC ─(refresh)─> PSC
            ├─> serveur de l'appli ───┤
client lourd┘   (jeton poste)         └─ IMAP 143 / SMTP 587, STARTTLS, XOAUTH2 ─> opérateur MSSanté (MOTCO2)
```

- **Le jeton PSC reste sur le serveur de l'appli.** L'API LPS MSSanté exige l'access token PSC lui-même
  (pas de token exchange) : le serveur le demande au proxy (`POST /psc/access-token`, renouvelé par le proxy
  s'il expire dans moins de 30 s) à chaque ouverture de connexion, le garde en mémoire le temps de
  l'authentification XOAUTH2, ne le journalise ni ne le persiste (ECO.1.2.5). Le navigateur et le client
  lourd n'appellent jamais l'API LPS MSSanté et ne reçoivent jamais ce jeton : ils appellent l'API JSON
  de l'appli (`/messagerie/api/*` avec le cookie de session, `/poste/api/mss/*` avec le jeton poste).
- **Autoconfiguration** (ECO.1.1.9) : serveurs IMAP et SMTP trouvés par le DNS (SRV `_imap._tcp` et
  `_submission._tcp` du domaine de la BAL, priorité 10 des BAL personnelles). Un serveur peut être saisi
  dans les **réglages**, seulement pour les tests MOTCO2 de certificats.
- **TLS** (ECO.1.1.x) : TLS 1.2 au moins, suites du référentiel, DH ≥ 2048 ; seuls les certificats de
  l'IGC Santé (AC racine Élémentaire et AC Élémentaire Organisations, fournies dans `src/mss/ac`) sont
  acceptés ; date de validité et révocation vérifiées sur toute la chaîne avec les CRL, téléchargées dans
  `data/mss-crl` (toutes les 6 h) ; si le téléchargement échoue, la dernière CRL non expirée est gardée,
  et sans CRL valide la connexion est refusée.
- **Sessions** : une connexion IMAP par session PSC (partagée par les postes de la session nomade), ouverte
  à la première action, **rouverte automatiquement** si l'opérateur la ferme (ECO.1.2.7), **fermée** avec
  la session du proxy : fin de session nomade, déconnexion, refresh PSC refusé (ECO.1.2.6). SMTP : une
  connexion par envoi. Un refus d'authentification n'affecte que la messagerie (ECO.1.2.3).
- **Envoi** : libellé de l'expéditeur « Dr Prénom NOM » (ECO.2.2.7) ; `X-MSS-NIL` sur tous les messages ;
  archive IHE_XDM jointe avec CDA : `X-MSS-CODECDA` (code de chaque document) et `X-MSS-INS` (O/N, INS
  qualifiée), objet préfixé `XDM/1.0/DDM+` ; options DSN (`Return-Receipt-To` et DSN SMTP), MDN
  (`Disposition-Notification-To`) et `X-MSS-MES: FIN` vers un usager. Copie dans le dossier « Envoyés ».
- **Lecture** : messages d'usagers (Mon espace santé) distingués par une pastille « Usager », avec identité
  et INS (ECO.3.1.1, 3.1.2) ; préfixe `XDM/1.0/DDM+` masqué (ECO.3.1.3) ; HTML d'un message affiché dans
  une iframe `sandbox` sans script ni ressource externe (texte seul dans le client lourd).
- **Indisponible hors PSC** (503) ; non gérés : BAL organisationnelles et applicatives (certificat
  ORG_AUTH_CLI), recherche dans l'Annuaire Santé (ECO.3.1.4), OCSP (CRL seules).

Configuration (section `mss`) :

```yaml
mss:
  actif: true
  domaine: mail-tests-editeur.espacedeconfiance.mssante.fr   # BAL par défaut <identifiant national PSC>@domaine
  nil: "<référence produit Convergence>"                       # X-MSS-NIL, obligatoire : envoi refusé sans
  adressesUsager: [184131175@mail-tests-editeur.espacedeconfiance.mssante.fr]   # usager de test MOTCO2
```

Tests MOTCO2 (BAL `<idNat PSC>@mail-tests-editeur.espacedeconfiance.mssante.fr`, créée dans l'outil de
gestion de compte MOTCO2 avec le NIL du logiciel) : accès IMAP, autoconfiguration, envoi, TLS, indicateurs
(entêtes, mail patient), réouverture IMAP et SMTP ; certificats expiré, révoqué et non IGC Santé : saisir
`mail-psc-expire-…`, `mail-psc-revoq-…` ou `mail-psc-nonigc-tests-editeur.espacedeconfiance.mssante.fr` dans
les réglages, puis ouvrir la boîte ou envoyer : la connexion doit être refusée. Rundeck vérifie l'adresse
IP publique du poste qui exécute **le serveur de l'appli**.

### Client lourd (architecture mixte navigateur + client lourd + serveur)

Un client lourd de démonstration (Electron) est fourni dans un dépôt séparé : [deii-session-nomade-client-lourd](https://github.com/ansforge/deii-session-nomade-client-lourd).
L'authentification (PSC, clé de sécurité de la session nomade, accès hors PSC) se fait **dans le navigateur
système** ; le client reçoit un code sur son adresse locale `127.0.0.1` et l'échange avec PKCE contre
un **jeton poste**. Le client devient un **poste de la session nomade** (mode « client ») : verrouillage,
inactivité, durée maximale et fin de session s'appliquent comme pour un navigateur. Les jetons PSC
restent sur le serveur.

- `GET /poste/connexion` : ouverte par le client (`redirect_uri` loopback, `state`, `code_challenge` S256,
  `libelle`, `mode=nomade` pour changer d'utilisateur), puis `/poste/autoriser` :
  authentification si besoin et consentement ; redirection vers `http://127.0.0.1:<port>/retour?code=…&state=…`.
  Sans `mode`, la page propose le bouton unique « Me connecter avec ma clé de sécurité ». En `mode=nomade`,
  une seule action : « Présenter ma clé de sécurité et autoriser le client lourd ».
- `POST /poste/jeton` : `code` + `code_verifier` + `redirect_uri` → `access_token` (Bearer, opaque).
- `/poste/api/*` (jeton Bearer, JSON) : `session`, `activite`, `insi`, `dmp` (TD0.2), `deverrouillage`, `quitter`.
  401 : session terminée ; 440 : poste verrouillé ; 503 : hors PSC ; 409 : lieu d'exercice à choisir.
- Déverrouillage **sur place** : `POST /poste/api/deverrouillage` (permis sur un poste verrouillé) renvoie
  l'URL `/poste/deverrouiller?demande=…` (2 min, usage unique), ouverte par le client dans le navigateur.
  Un seul bouton « Présenter ma clé de sécurité » : la clé décide (titulaire : déverrouillage ; collègue
  connecté ailleurs : le poste passe sur sa session ; clé sans session : message « Pas de session nomade
  active », qui renvoie à « Changer d'utilisateur » sur l'écran verrouillé du client).
  L'écran verrouillé du client propose aussi « Changer d'utilisateur » : connexion PSC dans le navigateur
  (`mode=nomade`), nouveau jeton ; l'ancien poste quitte la session du titulaire (`quitter`, permis verrouillé).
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

- Session nomade : la page reçoit les identifiants des clés de tous les comptes enrôlés (voir plus haut).
