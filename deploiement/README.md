# Déployer avec Docker

Ce dossier lance le POC complet, **proxy EDC PSC + appli**, à partir des images publiées sur le registre GitHub :

| Image | Source |
|---|---|
| `ghcr.io/ansforge/psc-edc-proxy-esante:feature-proxy-dmp-desir-auth-appli` | [psc-edc-proxy-esante](https://github.com/ansforge/psc-edc-proxy-esante/tree/feature/proxy-dmp-desir-auth-appli), branche `feature/proxy-dmp-desir-auth-appli` |
| `ghcr.io/ansforge/deii-lgo-session-nomade-web:feature-poc-lps-web` | ce dépôt, branche `feature/poc-lps-web` |

Les images sont reconstruites et publiées à chaque push sur ces branches ; une étiquette par commit (7 caractères)
permet aussi de figer une version.

## Avant de commencer

Les images ne contiennent **aucun secret** : la configuration et les certificats sont montés en volume depuis
`config/` (dossier ignoré par Git). Il vous faut :

| Élément | Où l'obtenir |
|---|---|
| Un **client Pro Santé Connect** (environnement BAS), avec le redirect_uri `http://localhost:8080/callback` déclaré | ANS, équipe Pro Santé Connect |
| Le **certificat IGC-Santé** du client (`.p12`) et son mot de passe, pour le mTLS vers PSC et les API | IGC-Santé (certificat d'organisation de test) |
| Les **certificats d'autorité IGC-Santé** (`.crt`, PEM) des environnements visés | site de l'IGC-Santé (racine et AC « élémentaire organisations », test et production) |
| Pour INSi, l'ordonnance numérique et le DMP : un **numéro d'autorisation CNDA** (IDAM) et les accès aux environnements de test | CNDA, GIE SESAM-Vitale, DMP |

Docker Desktop (Windows, macOS) ou Docker Engine avec le plugin Compose (Linux).

## Préparer le dossier `config/`

```text
deploiement/
├── docker-compose.yml
├── config/
│   ├── proxy/
│   │   ├── application.yml      copie adaptée de proxy/application.example.yml
│   │   └── client-psc.p12       certificat IGC-Santé du client PSC
│   ├── appli/
│   │   ├── config.yml           copie adaptée de ../config/config.example.yml
│   │   ├── app-key.pem          clé privée de l'appli (générée ci-dessous)
│   │   └── app-key.pub.pem      clé publique, montée dans le proxy
│   └── certificates/            AC IGC-Santé (.crt, format PEM)
└── data/                        base SQLite de l'appli (créée au démarrage)
```

1. **Proxy** : copier `proxy/application.example.yml` en `config/proxy/application.yml`, puis renseigner le nom
   du client PSC (`psc.clients`) et le mot de passe du certificat (`secret`). Adapter les routes si besoin.
2. **Appli** : copier `../config/config.example.yml` en `config/appli/config.yml`, puis renseigner au minimum
   `app.sessionSecret` (valeur aléatoire longue), `proxy.clientId` (le même nom que dans le proxy) et, pour
   INSi et le DMP, la section `lps` (IDAM CNDA…). Les URL et le dossier de données sont fixés par
   `docker-compose.yml`.
3. **Clé de l'appli** : à générer **avant** le premier démarrage, car le proxy lit la clé publique au lancement
   (si le fichier manque, Docker monte un dossier vide à sa place et le proxy échoue) :

   ```bash
   docker compose run --rm --no-deps appli node -e "import('./src/cleApplication.js').then((m) => new m.CleApplication('/usr/app/config/app-key.pem'))"
   ```

   Variante sans Docker :
   `openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out config/appli/app-key.pem`,
   puis `openssl ec -in config/appli/app-key.pem -pubout -out config/appli/app-key.pub.pem`.

Sous Linux, l'appli tourne avec l'utilisateur `node` (uid 1000) : donner les droits d'écriture sur `config/appli`
(génération de la clé) et `data/` (`sudo chown -R 1000 config/appli data`).

## Démarrer

```bash
cd deploiement
docker compose up -d
docker compose logs -f          # suivre les journaux
```

- Appli : <http://localhost:3000> ; proxy : <http://localhost:8080/check/alive>.
- Arrêt : `docker compose down` (la base reste dans `data/`).
- Mise à jour : `docker compose pull && docker compose up -d`.
- Version figée : `IMAGE_APPLI=ghcr.io/ansforge/deii-lgo-session-nomade-web:<commit>` et
  `IMAGE_PROXY=ghcr.io/ansforge/psc-edc-proxy-esante:<commit>` dans l'environnement ou un fichier `.env`.

## Points d'attention

- **Secrets hors des images et hors de Git** : `config/` et `data/` sont ignorés par Git. Le `.p12`, son mot de
  passe, `app-key.pem` et `sessionSecret` ne doivent jamais être commités ni copiés dans une image. `data/`
  contient la base de l'appli (comptes, clés publiques des MIE, identifiant de session du proxy) : à protéger.
- **Un client PSC par déploiement** : le redirect_uri déclaré chez PSC doit correspondre à l'URL publique du
  proxy (`http://localhost:8080/callback` ici). Un autre hôte ou un autre port impose de le déclarer aussi.
- **WebAuthn (MIE) exige `localhost` ou HTTPS** : en dehors du poste local, placer l'appli **et** le proxy
  derrière un reverse proxy TLS (Caddy, Traefik, nginx) et mettre à jour `APP_PUBLIC_URL`, `PROXY_PUBLIC_URL`
  et le redirect_uri PSC. Sans HTTPS, l'enrôlement et la reprise par le MIE échouent.
- **Une seule instance du proxy** : sessions, codes à usage unique et `jti` sont en mémoire. Un redémarrage
  du proxy ferme toutes les sessions : se reconnecter avec PSC.
- **Appels serveur et appels du navigateur** : l'appli appelle le proxy par le réseau Docker
  (`http://proxy:8080`), le navigateur par `http://localhost:8080`. Les deux URL sont distinctes dans
  `docker-compose.yml`.
- **Environnements de test** : l'exemple vise PSC BAS, DMP dev1 et DESIR qualification. Les numéros AM et
  identités de test sont décrits dans le README de l'appli.

## Vérification automatique

La CI de ce dépôt (`.github/workflows/ci.yml`) démarre ce `docker-compose.yml` avec une configuration
factice et vérifie que le proxy (`/check/alive`) et l'appli répondent. Elle ne teste pas la connexion PSC,
qui demande un vrai client et son certificat.
