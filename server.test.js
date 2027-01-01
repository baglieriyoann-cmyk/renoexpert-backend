'use strict';

// Charge le vrai server.js avec une base, une IA et un traitement d'image factices,
// puis l'interroge en HTTP sur la machine locale. Aucun service réel n'est appelé.

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const http = require('node:http');

const TOKEN = 'jeton-de-test';
const ai = { report: '', facts: null };
const queries = [];

class FakePool {
  on() {}
  async query(sql) {
    queries.push(sql);
    if (/FROM users WHERE session_token/.test(sql)) return { rows: [{ id: 1, email: 'test@example.com', plan: 'illimite', profil: [] }], rowCount: 1 };
    if (/FROM users u\b/.test(sql)) return { rows: [], rowCount: 0 };
    if (/COUNT\(|AVG\(/.test(sql)) return { rows: [{ total: '0' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }
  async connect() { return { query: (...a) => this.query(...a), release() {} }; }
}

class FakeAnthropic {
  static async toFile() { return {}; }
  constructor() {
    const create = async request => {
      if (!request.tools) return { content: [{ type: 'text', text: ai.report }] };
      if (ai.facts instanceof Error) throw ai.facts;
      return { content: [{ type: 'tool_use', input: ai.facts }] };
    };
    this.messages = { create };
    this.beta = { messages: { create }, files: { upload: async () => ({ id: 'f' }) } };
  }
}

const fakes = {
  pg: { Pool: FakePool },
  sharp: () => ({ rotate() { return this; }, resize() { return this; }, jpeg() { return this; }, png() { return this; }, toBuffer: async () => Buffer.from('image') }),
  '@anthropic-ai/sdk': FakeAnthropic
};

let base, server, pdfInput;

test.before(async () => {
  Object.assign(process.env, { ADMIN_TOKEN: TOKEN, PORT: '0', ANTHROPIC_API_KEY: 'x', DATABASE_URL: '', BREVO_API_KEY: '', NOTIFICATION_EMAIL: '' });
  const load = Module._load;
  Module._load = function (request, ...rest) { return fakes[request] || load.call(this, request, ...rest); };
  const { setInterval: every, setTimeout: later, fetch: realFetch } = global;
  global.setInterval = (...a) => every(...a).unref();
  global.setTimeout = (fn, ms, ...a) => { const t = later(fn, ms, ...a); if (ms >= 10000) t.unref(); return t; };
  global.fetch = (url, options) => String(url).startsWith('http://127.0.0.1') ? realFetch(url, options) : Promise.reject(new Error('réseau coupé pendant les tests'));
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...a) { server = this; return listen.apply(this, a); };

  // On garde une trace des données remises au moteur PDF
  const report = require('./pdf/marchandReport');
  const render = report.generateMarchandPDF;
  report.generateMarchandPDF = (data, res) => { pdfInput = data; return render(data, res); };

  require('./server');
  await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
});

test.after(() => { server.closeAllConnections(); server.close(); });

const call = (path, options = {}) => fetch(base + path, { redirect: 'manual', ...options });
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

const PAGES = ['/admin/feedbacks', '/admin/users', '/admin/analytics', '/admin/feedbacks/export', '/admin/backup', '/admin/backup/email',
  '/admin/maintenance', '/admin/maintenance/clean-old-projects', '/admin/maintenance/fix-toast', '/admin/maintenance/rebuild-projets'];
const APIS = ['/api/admin/prix-caps', '/api/admin/dpe-coefficients', '/api/dvf-test'];

test('un favori avec le jeton ouvre la session puis le retire de l’adresse', async () => {
  for (const path of PAGES) {
    const res = await call(path + '?token=' + TOKEN);
    assert.equal(res.status, 303, path);
    assert.equal(res.headers.get('location'), path);
    assert.match(res.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  }
  const wrong = await call('/admin/users?token=faux');
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get('set-cookie'), null);
});

test('un jeton dans l’adresse est refusé sur les routes API', async () => {
  for (const path of APIS) {
    const res = await call(path + '?token=' + TOKEN);
    assert.ok([401, 403].includes(res.status), path + ' → ' + res.status);
    assert.equal((await res.text()).includes(TOKEN), false, path);
  }
  for (const path of ['/api/admin/credits', '/api/admin/prix-caps', '/api/admin/dpe-coefficients']) {
    assert.equal((await call(path + '?token=' + TOKEN, json({ email: 'a@b.fr', credits: 1 }))).status, 403, path);
  }
  const prospects = await call('/api/admin/prospects?token=session', { headers: { Authorization: 'Bearer session' } });
  assert.equal(prospects.status, 401);
});

test('connexion par formulaire : cookie protégé, pages sans jeton', async () => {
  const form = token => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token, next: '/admin/users' }).toString() });
  assert.equal((await call('/admin/login', form('faux'))).status, 401);
  const ok = await call('/admin/login', form(TOKEN));
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.get('location'), '/admin/users');
  const cookie = ok.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly; Secure; SameSite=Strict/);
  assert.equal(cookie.includes(TOKEN), false);

  const headers = { Cookie: cookie.split(';')[0] };
  for (const path of ['/admin/feedbacks', '/admin/users', '/admin/analytics']) {
    const res = await call(path, { headers });
    const page = await res.text();
    assert.equal(res.status, 200, path);
    assert.equal(page.includes(TOKEN) || page.includes('?token='), false, path);
  }
  assert.equal((await call('/admin/users', { headers: { Cookie: headers.Cookie.slice(0, -1) + '0' } })).status === 200, headers.Cookie.endsWith('0'));
});

test('les scripts passent par l’en-tête Authorization', async () => {
  const res = await call('/api/admin/prix-caps', { headers: { Authorization: 'Bearer ' + TOKEN } });
  assert.equal(res.status, 200);
});

test('un jeton de session placé dans l’adresse n’authentifie pas', async () => {
  assert.equal((await call('/api/auth/me?token=session')).status, 401);
  assert.notEqual((await call('/api/auth/me', { headers: { Authorization: 'Bearer session' } })).status, 401);
});

test('ouvrir une page de maintenance ne modifie aucune donnée', async () => {
  queries.length = 0;
  for (const path of PAGES.filter(p => /maintenance|backup\/email/.test(p))) {
    assert.equal((await call(path, { headers: { Authorization: 'Bearer ' + TOKEN } })).status, 200, path);
  }
  assert.deepEqual(queries.filter(sql => /^\s*(UPDATE|DELETE|TRUNCATE|INSERT|VACUUM)/i.test(sql)), []);
  assert.equal((await call('/admin/maintenance/rebuild-projets', { method: 'POST' })).status, 401);
});

const bearer = { Authorization: 'Bearer session' };
const report = (avis = '🟢 GO — Bel emplacement.', intro = 'Maison à rénover.') => `## Synthèse exécutive
${intro}

## Analyse du bien
Aucun DPE n’a été fourni : classe actuelle E.

## Tableau financier prévisionnel
### Coûts
- Prix achat : 110 000 €
- Frais notaire MB (3%) : 3 300 €
- Travaux matériaux : 28 500 €
- TOTAL : 141 800 €
### Revenus
- Prix de revente estimé : 160 000 €
### Marge
- Marge brute : 1 €
- Rentabilité : 1 %

## Prix d'achat à proposer selon la marge visée
| Scénario | Prix d'achat proposé | Marge brute résultante | Rentabilité |
|---|---|---|---|
| Offre réaliste (recommandée) | 98 000 € | 1 € | 1 % |

## Recommandation finale
${avis}`;

const ddt = { dpe: [{ portee: 'logement', classe_energie: 'D' }], surfaces: [{ m2: 82.88, type: 'Carrez' }] };
const file = (form, field, name) => form.append(field, new Blob(['%PDF-1.4'], { type: 'application/pdf' }), name);

async function refine(previousAnalysis, withDocument) {
  const fields = { previousAnalysis, instructions: 'affine', prix_demande: '110000', surface: '81', nb_lots: '1', surface_habitable: '81' };
  if (!withDocument) return (await call('/api/refine/marchand', json(fields, bearer))).json();
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => form.append(k, v));
  file(form, 'documents', 'nouveau.pdf');
  return (await call('/api/refine/marchand', { method: 'POST', headers: bearer, body: form })).json();
}

test('analyse, affinement et PDF restent cohérents', async () => {
  ai.report = report();
  ai.facts = ddt;
  const form = new FormData();
  Object.entries({ surface: '81', prix_demande: '110000', location: 'Margny', lots_json: JSON.stringify([{ name: 'Lot 1', m2: '81' }]), documents_shared: 'false' }).forEach(([k, v]) => form.append(k, v));
  form.append('photos', new Blob(['x'], { type: 'image/jpeg' }), 'p.jpg');
  file(form, 'documents', 'ddt.pdf');
  const first = await (await call('/api/analyze/marchand', { method: 'POST', headers: bearer, body: form })).json();
  assert.equal(first.success, true, first.error);
  assert.match(first.analysis, /classe actuelle : D/);
  assert.doesNotMatch(first.analysis, /Aucun DPE|classe actuelle E/);
  assert.match(first.analysis, /GO avec négociation/);

  // Sans nouveau document : le contrôle est conservé à l'identique
  const section = text => text.split('## Contrôle des documents')[1].split('\n## ')[0];
  const kept = await refine(first.analysis, false);
  assert.match(section(kept.analysis), /les documents n’ont pas été relus/);
  assert.equal(section(kept.analysis).replace(/- Contrôle repris de l’analyse précédente[^\n]*\n/, ''), section(first.analysis));

  // Nouveau document, relevé en échec puis vide : l'ancien relevé n'est pas repris
  for (const facts of [new Error('panne'), { dpe: [], surfaces: [] }]) {
    ai.facts = facts;
    const failed = await refine(first.analysis, true);
    assert.match(failed.analysis, /État documentaire : non vérifié/);
    assert.doesNotMatch(section(failed.analysis), /classe actuelle|82,88/);
  }

  const res = await call('/api/pdf/marchand', json({ analysis: first.analysis, prix_demande: '110000', surface: '81', location: 'Margny' }, bearer));
  assert.equal(res.status, 200);
  await res.arrayBuffer();
  assert.equal(pdfInput.analysis, first.analysis);
});

test('un texte non rapproché donne le même avis réservé à l’écran et au PDF', async () => {
  ai.report = report('🟢 GO — Bel emplacement.', 'La marge atteint environ 45 000 € selon nous.');
  const screen = await refine(ai.report, false);
  assert.match(screen.analysis, /Avis à confirmer/);
  assert.doesNotMatch(screen.analysis, /\bGO\b/);
  const res = await call('/api/pdf/marchand', json({ analysis: screen.analysis, prix_demande: '110000' }, bearer));
  await res.arrayBuffer();
  assert.equal(pdfInput.analysis, screen.analysis);
  assert.equal(pdfInput.finance.textVerified, false);
});
