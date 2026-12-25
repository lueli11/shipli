// Läuft im Build-Pod neben BuildKit (buildJob in deploy.ts) und steht zwischen dem Build und zot. Der Build führt fremden
// Code aus; er kennt das zot-Passwort nicht und kommt nur hier durch: nur ins Repo seines Projekts, nur mit den Tags
// dieses Deploys und nur mit so vielen Bytes, wie der User noch Platz hat (registryRoom in limits.ts). zot selbst kann nur
// die Grösse fertiger Images begrenzen, nicht was jemand hochlädt, ohne ein Image daraus zu machen.

/** Erster Port auf 127.0.0.1, pro zot-Instanz einer. */
export const GATE_PORT = 5000;

// als Text, weil er mit node -e in einem fremden Image startet; darum ohne Template-Strings
export const PUSH_GATE = `
const http = require('node:http');
const { auths } = JSON.parse(require('node:fs').readFileSync('/zot/config.json', 'utf8'));
const { TARGETS, REPO, SHA, LIMIT } = process.env;
const allowed = new RegExp('^/v2/(' + REPO + '/(blobs/(uploads/[A-Za-z0-9_-]*|sha256:[0-9a-f]{64})|manifests/(' + SHA + '|buildcache|sha256:[0-9a-f]{64})))?([?]|$)');
const sent = TARGETS.split(' ').map(() => 0); // pro Instanz: jede hat ihre eigene Platte und bekommt dasselbe Image
let most = 0, toldFull = false, errors = 0, requests = 0;
const report = () => { const n = Math.max(...sent); if (n > most) console.log('gesendet ' + (most = n)); };
TARGETS.split(' ').forEach((target, i) => {
  const [host, port] = target.split(':');
  const server = http.createServer((req, res) => {
    const deny = (status, message) => {
      if (res.headersSent) return res.destroy();
      res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ errors: [{ code: 'DENIED', message }] }), () => req.destroy());
    };
    const full = () => {
      if (!toldFull) console.log('voll');
      toldFull = true;
      deny(413, 'no space left for this user');
    };
    req.on('error', () => {});
    res.on('error', () => {});
    if (++requests > 20000) return deny(429, 'too many requests in one build'); // tausende winzige Manifeste hielten zot auf Trab
    if (!allowed.test(req.url)) return deny(403, 'only ' + REPO);
    if (sent[i] + Number(req.headers['content-length'] || 0) > LIMIT) return full();
    const up = http.request({ agent: false, host, port, method: req.method, path: req.url, headers: { ...req.headers, host: target, authorization: 'Basic ' + (auths[target] || {}).auth } }, (r) => {
      r.on('error', () => res.destroy());
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    let over = false;
    up.on('error', () => over || deny(502, 'registry not reachable'));
    res.on('close', () => up.destroy());
    req.on('data', (chunk) => {
      if (over) return;
      sent[i] += chunk.length;
      if (sent[i] <= LIMIT) return;
      over = true;
      req.unpipe(up);
      up.destroy();
      full();
    });
    req.on('close', report); // auch nach einem Abbruch: was ankam, liegt bei zot auf der Platte
    req.pipe(up);
  });
  server.requestTimeout = 0; // grosse Layer brauchen länger als die 5 min von Node
  server.maxConnections = 64; // ein Absturz wegen vollem Speicher setzte den Zähler zurück
  server.listen(${GATE_PORT} + i, '127.0.0.1');
});
process.on('uncaughtException', (err) => { if (errors++ < 10) console.log('Fehler: ' + err.message); });
process.on('SIGTERM', () => { report(); process.exit(0); }); // als PID 1 sonst ignoriert, der Pod wartete 30 s
`;

/** Liest aus dem Log des Wächters, wie viel hochgeladen wurde und ob die Grenze griff. */
export const readGateLog = (log: string) => ({
  bytes: Math.max(0, ...[...log.matchAll(/^gesendet (\d+)$/gm)].map((m) => Number(m[1]))),
  full: /^voll$/m.test(log),
});
