import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Base SQLite de l'appli (module node:sqlite intégré à Node, sans dépendance native).
 * Fichier : cfg.app.dataDir/lps-poc.db (data/ par défaut, volume en Docker).
 */
export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS users (
      id                      INTEGER PRIMARY KEY AUTOINCREMENT,
      login                   TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash           TEXT NOT NULL,
      rpps                    TEXT NOT NULL UNIQUE,
      nom                     TEXT,
      prenom                  TEXT,
      psc_enrolement_confirme TEXT,          -- date ISO de la confirmation déclarative
      cree_le                 TEXT NOT NULL,
      derniere_connexion      TEXT
    );

    CREATE TABLE IF NOT EXISTS fido_credentials (
      id            TEXT PRIMARY KEY,        -- credential ID (base64url)
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      public_key    TEXT NOT NULL,           -- clé publique COSE (base64url)
      counter       INTEGER NOT NULL DEFAULT 0,
      transports    TEXT,                    -- JSON
      aaguid        TEXT,
      libelle       TEXT,
      cree_le       TEXT NOT NULL,
      derniere_utilisation TEXT
    );
    CREATE INDEX IF NOT EXISTS fido_credentials_user ON fido_credentials(user_id);

    -- Session nomade : une par utilisateur connecté via PSC, partagée par ses postes (horodatages en ms)
    CREATE TABLE IF NOT EXISTS nomad_sessions (
      id                 TEXT PRIMARY KEY,
      user_id            INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      proxy_session_id   TEXT NOT NULL,
      national_id        TEXT,
      userinfo           TEXT NOT NULL,      -- JSON
      choix_activite     TEXT,               -- JSON : lieu d'exercice / secteur choisis
      choix_lieu_requis  INTEGER NOT NULL DEFAULT 0,
      cree_le            INTEGER NOT NULL,
      expire_le          INTEGER NOT NULL,   -- cree_le + durée maximale
      derniere_activite  INTEGER NOT NULL,   -- tous postes confondus
      dernier_rafraichissement INTEGER,      -- dernier /refresh du proxy (jetons PSC et d'API renouvelés)
      statut             TEXT NOT NULL DEFAULT 'active',  -- active | terminee
      motif_fin          TEXT,
      termine_le         INTEGER
    );
    CREATE INDEX IF NOT EXISTS nomad_sessions_user ON nomad_sessions(user_id, statut);

    -- Poste (navigateur) rattaché à une session nomade
    CREATE TABLE IF NOT EXISTS postes (
      id                 TEXT PRIMARY KEY,
      nomad_id           TEXT NOT NULL REFERENCES nomad_sessions(id) ON DELETE CASCADE,
      libelle            TEXT,
      mode               TEXT,               -- psc (connexion PSC) | fido (reprise par le MIE)
      cree_le            INTEGER NOT NULL,
      derniere_activite  INTEGER NOT NULL,
      verrouille         INTEGER NOT NULL DEFAULT 0,
      verrouille_le      INTEGER,
      statut             TEXT NOT NULL DEFAULT 'active'   -- active | terminee
    );
    CREATE INDEX IF NOT EXISTS postes_nomad ON postes(nomad_id, statut);
  `);
  // Bases créées avant le rafraîchissement proactif : colonne ajoutée
  const colonnes = db.prepare('PRAGMA table_info(nomad_sessions)').all().map((c) => c.name);
  if (!colonnes.includes('dernier_rafraichissement')) db.exec('ALTER TABLE nomad_sessions ADD COLUMN dernier_rafraichissement INTEGER');
  // Rôle administrateur (attribué par scripts/admin.js) et paramètres modifiables par un administrateur
  const colonnesUsers = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!colonnesUsers.includes('admin')) db.exec('ALTER TABLE users ADD COLUMN admin INTEGER NOT NULL DEFAULT 0');
  db.exec(`
    CREATE TABLE IF NOT EXISTS parametres (
      cle         TEXT PRIMARY KEY,
      valeur      TEXT NOT NULL,           -- JSON
      modifie_le  TEXT NOT NULL,
      modifie_par TEXT
    );
    -- Messagerie MSSanté : BAL personnelle du compte et serveurs saisis (sinon autoconfiguration DNS)
    CREATE TABLE IF NOT EXISTS mss_reglages (
      user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      bal         TEXT,
      imap_hote   TEXT,
      smtp_hote   TEXT,
      modifie_le  TEXT NOT NULL
    );
  `);
  return db;
}
