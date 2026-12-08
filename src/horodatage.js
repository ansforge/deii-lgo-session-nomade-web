/**
 * Horodatage des journaux de la console (heure locale, à la milliseconde) : permet de rapprocher les
 * traces de l'appli de celles des serveurs distants (MOTCO2, proxy…). Importé en premier par server.js.
 */
const deux = (n, l = 2) => String(n).padStart(l, '0');

export function horodatage(d = new Date()) {
  return `${d.getFullYear()}-${deux(d.getMonth() + 1)}-${deux(d.getDate())} `
    + `${deux(d.getHours())}:${deux(d.getMinutes())}:${deux(d.getSeconds())}.${deux(d.getMilliseconds(), 3)}`;
}

for (const niveau of ['log', 'info', 'warn', 'error']) {
  const origine = console[niveau].bind(console);
  console[niveau] = (...args) => origine(horodatage(), ...args);
}
