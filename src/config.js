import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Charge la configuration YAML (CONFIG_FILE, sinon config/config.yml).
 * Les variables d'environnement PROXY_URL, PROXY_PUBLIC_URL et APP_PUBLIC_URL
 * surchargent le fichier (utile en Docker).
 */
export function loadConfig() {
  const file = process.env.CONFIG_FILE || path.join(ROOT, 'config', 'config.yml');
  if (!fs.existsSync(file)) {
    throw new Error(
      `Configuration introuvable : ${file}\n` +
        'Copier config/config.example.yml en config/config.yml et l\'adapter.'
    );
  }
  const cfg = YAML.parse(fs.readFileSync(file, 'utf8'));

  if (process.env.PROXY_URL) cfg.proxy.url = process.env.PROXY_URL;
  if (process.env.PROXY_PUBLIC_URL) cfg.proxy.publicUrl = process.env.PROXY_PUBLIC_URL;
  if (process.env.APP_PUBLIC_URL) cfg.app.publicUrl = process.env.APP_PUBLIC_URL;
  if (process.env.DATA_DIR) cfg.app.dataDir = process.env.DATA_DIR;

  for (const key of ['url', 'publicUrl']) cfg.proxy[key] = cfg.proxy[key].replace(/\/+$/, '');
  cfg.app.publicUrl = cfg.app.publicUrl.replace(/\/+$/, '');
  cfg.app.port = Number(process.env.PORT || cfg.app.port || 3000);
  cfg.professionnels ||= {};
  cfg.patientParDefaut ||= {};
  return cfg;
}

export { ROOT };
