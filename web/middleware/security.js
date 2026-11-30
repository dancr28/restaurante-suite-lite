const { randomBytes } = require('node:crypto');
const db = require('../config/db'),
  config = require('../config/env');
const { equal } = require('../lib/pin');
const sessions = new Map(),
  attempts = new Map();
const settings = require('../services/settings.service');
const { can, actionFor } = require('../lib/permissions');
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of sessions) if (v.expires <= now) sessions.delete(k);
  for (const [k, v] of attempts) if (v.until <= now) attempts.delete(k);
}, 60000).unref();
function token(req) {
  return (req.headers.cookie || '')
    .split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('ops_session='))
    ?.slice(12);
}
async function issue(req, res, user) {
  const maxAge = (await settings.get()).security.sessionHours * 3600000;
  sessions.delete(token(req));
  const id = randomBytes(32).toString('hex');
  sessions.set(id, { userId: user.id, expires: Date.now() + maxAge });
  res.cookie('ops_session', id, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.secureCookies,
    maxAge,
    path: '/',
  });
}
function logout(req, res) {
  sessions.delete(token(req));
  res.clearCookie('ops_session', { path: '/' });
  res.json({ success: true });
}
async function loginLimit(req, res, next) {
  const cfg = await settings.get();
  const key = req.ip,
    now = Date.now();
  let a = attempts.get(key);
  if (!a || a.until <= now) {
    if (attempts.size >= 10000) return res.status(429).json({ error: 'Intenta más tarde' });
    a = { count: 0, until: now + 60000 };
    attempts.set(key, a);
  }
  if (++a.count > cfg.security.loginAttempts)
    return res.status(429).json({ error: 'Demasiados intentos. Espera un minuto.' });
  next();
}
function sameOrigin(req, res, next) {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host)
          return res.status(403).json({ error: 'Origen no permitido' });
      } catch {
        return res.sendStatus(403);
      }
    }
    if (req.headers['sec-fetch-site'] === 'cross-site') return res.sendStatus(403);
  }
  next();
}
async function authorize(req, res, next) {
  const devices = [
    '/attendance/check-huella',
    '/admin/enrolar-huella/comando-esp',
    '/admin/enrolar-huella/reportar-esp',
  ];
  if (devices.includes(req.path)) {
    if (!config.deviceToken || !equal(req.headers['x-device-token'], config.deviceToken))
      return res.status(401).json({ error: 'Dispositivo no autorizado' });
    return next();
  }
  const session = sessions.get(token(req));
  if (!session || session.expires < Date.now())
    return res.status(401).json({ error: 'Inicia sesión nuevamente' });
  const [[user]] = await db.query('SELECT id,nombre,rol FROM usuarios WHERE id=? AND activo=TRUE', [
    session.userId,
  ]);
  if (!user) return res.status(401).json({ error: 'Usuario inactivo' });
  req.user = user;
  const section = req.path.split('/')[1];
  const cfg = await settings.get();
  req.settings = cfg;
  const permission = actionFor(req.path, req.method);
  if (permission && !can(cfg, user.rol, permission))
    return res.status(403).json({ error: 'Tu rol no tiene permiso para esta operación' });
  if (user.rol !== 'admin' && section === 'attendance') {
    const target = req.body?.usuario_id || req.path.match(/^\/attendance\/estado-dia\/(\d+)$/)?.[1];
    if (target && Number(target) !== user.id)
      return res.status(403).json({ error: 'Sólo puedes registrar tu propia asistencia' });
  }
  if (req.body) {
    for (const field of ['usuario_nombre', 'usuario_reembolso_nombre', 'cajero', 'creado_por'])
      if (field in req.body) req.body[field] = user.nombre;
    if (section === 'shifts') req.body.usuario_id = user.id;
  }
  next();
}
module.exports = { issue, logout, loginLimit, sameOrigin, authorize };
