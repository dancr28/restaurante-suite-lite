'use strict';
const db = require('../config/db');
const settings = require('./settings.service');
const config = require('../config/env');
let botState = { status: 'sin comprobar' };
let cachedAlerts = [];
const notified = new Map();
async function snapshot() {
  const cfg = await settings.get();
  const devices = [
    { id: 'server', name: 'Servidor', status: 'en línea', detail: 'Puerto ' + config.port },
  ];
  const alerts = [];
  const bio = require('./biometric.service').status(cfg.devices.biometricOfflineSeconds);
  devices.push({
    id: 'biometric',
    name: cfg.biometric.readerName,
    status: !cfg.biometric.enabled
      ? 'deshabilitado'
      : bio.online
        ? 'en línea'
        : bio.age_ms === null
          ? 'sin contacto'
          : 'sin conexión',
    detail: [
      bio.ip,
      bio.firmware,
      bio.age_ms === null
        ? 'Nunca ha reportado'
        : Math.round(bio.age_ms / 1000) + ' s desde el contacto',
    ]
      .filter(Boolean)
      .join(' · '),
  });
  if (cfg.biometric.enabled && !bio.online && cfg.notifications.biometricOffline)
    alerts.push({ id: 'biometric', message: 'Lector biométrico sin conexión' });
  for (const screen of await require('./kds.service').listScreens()) {
    const age = screen.last_health_at
      ? Date.now() - new Date(screen.last_health_at).getTime()
      : Infinity;
    const online = Boolean(screen.last_health_ok) && age <= cfg.devices.kdsOfflineSeconds * 1000;
    devices.push({
      id: 'kds:' + screen.id,
      name: screen.nombre,
      status: !screen.enabled ? 'deshabilitado' : online ? 'en línea' : 'sin conexión',
      detail: screen.host + ':' + screen.port,
    });
    if (screen.enabled && !online && cfg.notifications.kdsOffline)
      alerts.push({ id: 'kds:' + screen.id, message: 'KDS sin conexión: ' + screen.nombre });
  }
  const [jobs] = await db.query(
    "SELECT printer_id,status,MAX(created_at) AS last_at,COUNT(*) AS total FROM print_jobs WHERE status IN ('blocked','failed','uncertain') GROUP BY printer_id,status",
  );
  for (const printer of cfg.printers)
    devices.push({
      id: 'printer:' + printer.id,
      name: printer.name,
      status: !printer.enabled
        ? 'deshabilitada'
        : jobs.some((j) => j.printer_id === printer.id)
          ? 'revisar cola'
          : 'sin error pendiente; conexión no comprobada',
      detail: printer.host + ':' + printer.port,
    });
  if (cfg.notifications.printErrors)
    for (const job of jobs)
      alerts.push({
        id: 'print:' + job.printer_id + ':' + job.status,
        message: `Impresión ${job.status}: ${job.total} trabajo(s)`,
      });
  devices.push({ id: 'whatsapp', name: 'WhatsApp', ...botState });
  if (
    cfg.whatsapp.enabled &&
    botState.status === 'sin conexión' &&
    cfg.notifications.whatsappOffline
  )
    alerts.push({ id: 'whatsapp', message: 'WhatsApp sin conexión' });
  if (cfg.notifications.lateOrders) {
    const [[row]] = await db.query(
      "SELECT COUNT(*) AS total FROM pedidos WHERE estado IN ('abierto','pendiente') AND created_at < DATE_SUB(NOW(),INTERVAL ? MINUTE)",
      [cfg.orders.criticalMinutes],
    );
    if (row.total)
      alerts.push({
        id: 'orders-late',
        message: row.total + ' pedido(s) exceden ' + cfg.orders.criticalMinutes + ' minutos',
      });
  }
  cachedAlerts = alerts;
  return {
    devices,
    alerts: cfg.notifications.web ? alerts : [],
    checkedAt: new Date().toISOString(),
  };
}
async function tick() {
  const cfg = await settings.get();
  if (cfg.whatsapp.enabled) {
    try {
      const response = await fetch(new URL('/status', config.botUrl), {
        headers: { 'x-bot-token': config.botToken },
        signal: AbortSignal.timeout(cfg.devices.requestTimeoutMs),
      });
      const data = await response.json();
      botState = { status: response.ok && data.ready ? 'en línea' : 'sin conexión' };
    } catch {
      botState = { status: 'sin conexión' };
    }
  } else botState = { status: 'deshabilitado' };
  await snapshot();
  const active = new Set(cachedAlerts.map((a) => a.id));
  for (const key of notified.keys()) if (!active.has(key)) notified.delete(key);
  if (cfg.notifications.whatsappAdmin)
    for (const alert of cachedAlerts) {
      if (Date.now() - (notified.get(alert.id) || 0) < cfg.notifications.cooldownMinutes * 60000)
        continue;
      const result = await require('./whatsapp.service').enviarNotificacionWhatsApp(alert.message);
      if (result.queued) notified.set(alert.id, Date.now());
    }
  return cfg.devices.monitorSeconds;
}
function start() {
  let timer,
    stopped = false;
  async function run() {
    let seconds = 30;
    try {
      seconds = await tick();
    } catch (err) {
      console.error('[devices]', err.message);
    }
    if (!stopped) {
      timer = setTimeout(run, seconds * 1000);
      timer.unref();
    }
  }
  run();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
module.exports = { snapshot, tick, start };
