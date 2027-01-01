'use strict';

// Accès aux pages et routes d'administration. Quatre moyens :
//   - favori : « ?token=<ADMIN_TOKEN> » sur une page (choix du propriétaire), aussitôt retiré de l'adresse ;
//   - navigateur : formulaire (POST) puis cookie de session signé, HttpOnly et SameSite=Strict ;
//   - script : en-tête « Authorization: Bearer <ADMIN_TOKEN> » ;
//   - requêtes POST existantes : champ « token » dans le corps.

const crypto = require('crypto');

const COOKIE = 'rx_admin';
const DURATION_S = 8 * 60 * 60;

const digest = value => crypto.createHash('sha256').update(String(value)).digest();
const same = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

function loginPage(action, failed) {
  return `<!DOCTYPE html><html lang="fr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Admin RénoExpert</title>
<style>body{font-family:sans-serif;background:#f5f7fb;min-height:100vh;display:flex;align-items:center;justify-content:center;margin:0;padding:20px}
.box{background:#fff;padding:32px;border-radius:14px;max-width:360px;width:100%;box-shadow:0 8px 30px rgba(0,0,0,.12)}
input,button{width:100%;padding:12px;border-radius:8px;font-size:15px;box-sizing:border-box;margin-top:12px}
input{border:2px solid #e0e0e0}button{border:0;background:#2F3E52;color:#fff;font-weight:600;cursor:pointer}.err{color:#c0392b;font-size:13px}</style></head>
<body><div class="box"><h1>Admin RénoExpert</h1>${failed ? '<p class="err">Jeton incorrect</p>' : ''}
<form method="POST" action="/admin/login"><input type="hidden" name="next" value="${action}"><input type="password" name="token" placeholder="Jeton d’administration" autocomplete="current-password" required autofocus><button>Se connecter</button></form>
</div></body></html>`;
}

function createAdminAuth(adminToken) {
  const sign = expiry => crypto.createHmac('sha256', String(adminToken)).update('admin-session:' + expiry).digest('hex');
  const matches = value => typeof value === 'string' && value.length > 0 && same(value, adminToken);

  function hasSession(req) {
    const found = String(req.headers.cookie || '').split(';').map(c => c.trim()).find(c => c.startsWith(COOKIE + '='));
    if (!found) return false;
    const [expiry, signature] = found.slice(COOKIE.length + 1).split('.');
    return Number(expiry) > Date.now() && !!signature && same(signature, sign(expiry));
  }

  function isAdmin(req) {
    const header = String(req.headers.authorization || '');
    if (header.startsWith('Bearer ') && matches(header.slice(7))) return true;
    if (req.method === 'POST' && req.body && matches(req.body.token)) return true;
    return hasSession(req);
  }

  function openSession(res) {
    const expiry = Date.now() + DURATION_S * 1000;
    res.setHeader('Set-Cookie', `${COOKIE}=${expiry}.${sign(expiry)}; Max-Age=${DURATION_S}; Path=/; HttpOnly; Secure; SameSite=Strict`);
  }

  // Seule une page d'administration locale peut servir de destination après connexion
  const safeNext = value => (/^\/admin\/[a-z/-]+$/.test(String(value)) && value !== '/admin/login' ? value : '/admin/feedbacks');

  return {
    requirePage(req, res, next) {
      if (req.method === 'GET' && matches(req.query.token)) {
        const url = new URL(req.originalUrl, 'http://local');
        url.searchParams.delete('token');
        openSession(res);
        return res.redirect(303, url.pathname + url.search);
      }
      if (isAdmin(req)) return next();
      res.status(401).send(loginPage(safeNext(req.path), false));
    },
    requireApi(req, res, next) {
      if (isAdmin(req)) return next();
      res.status(403).json({ error: 'Accès refusé' });
    },
    login(req, res) {
      const destination = safeNext(req.body && req.body.next);
      if (!matches(req.body && req.body.token)) return res.status(401).send(loginPage(destination, true));
      openSession(res);
      res.redirect(303, destination);
    }
  };
}

module.exports = { createAdminAuth };
