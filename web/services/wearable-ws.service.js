'use strict';

const { WebSocketServer, WebSocket } = require('ws');
const db = require('../config/db');
const settings = require('./settings.service');
const { verifyKey } = require('../lib/wearable-key');

const WS_PATH = '/ws/wearables';
const HELLO_TIMEOUT_MS = 10000;
const OFFLINE_TIMEOUT_MS = 90000;
const MAX_PAYLOAD = 16 * 1024;

let wss = null;
let staleTimer = null;

/*
 * Conexiones en memoria.
 * Nunca se guardan objetos WebSocket en MariaDB.
 *
 * device_id -> {
 *   ws,
 *   dbId,
 *   deviceId,
 *   hardwareId,
 *   authenticatedAt,
 *   lastMessageAt
 * }
 */
const clients = new Map();

function json(ws, payload) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;

  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

function error(ws, code, message) {
  json(ws, {
    type: 'error',
    code,
    message,
  });
}

function remoteIp(req) {
  return String(
    req.socket?.remoteAddress ||
    req.headers['x-forwarded-for'] ||
    '',
  ).slice(0, 64);
}

async function authenticate(ws, req, message) {
  const deviceId = String(message.device_id || '').trim();
  const hardwareId = String(message.hardware_id || '').trim();
  const key = String(message.key || '');
  const firmware = String(message.firmware || '').trim().slice(0, 80);
  const uptimeRaw = Number(message.uptime);

  if (!deviceId || !hardwareId || !key) {
    json(ws, {
      type: 'hello_ack',
      ok: false,
      reason: 'invalid_hello',
    });
    return false;
  }

  const [rows] = await db.query(
    `SELECT
       id,
       device_id,
       hardware_id,
       device_key_hash,
       activo
     FROM wearable_devices
     WHERE device_id = ?
     LIMIT 1`,
    [deviceId],
  );

  const device = rows[0];

  if (
    !device ||
    !device.activo ||
    !device.device_key_hash ||
    !verifyKey(key, device.device_key_hash)
  ) {
    console.warn(
      '[wearables] autenticación rechazada',
      deviceId,
      remoteIp(req),
    );

    json(ws, {
      type: 'hello_ack',
      ok: false,
      reason: 'unauthorized',
    });

    return false;
  }

  if (
    device.hardware_id &&
    String(device.hardware_id) !== hardwareId
  ) {
    console.warn(
      '[wearables] hardware_id no coincide',
      deviceId,
      remoteIp(req),
    );

    json(ws, {
      type: 'hello_ack',
      ok: false,
      reason: 'hardware_mismatch',
    });

    return false;
  }

  /*
   * Si el administrador registró el dispositivo sin hardware_id,
   * la primera autenticación válida enlaza el hardware físico.
   */
  if (!device.hardware_id) {
    try {
      await db.query(
        `UPDATE wearable_devices
         SET hardware_id = ?
         WHERE id = ?
           AND hardware_id IS NULL`,
        [hardwareId, device.id],
      );
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') {
        json(ws, {
          type: 'hello_ack',
          ok: false,
          reason: 'hardware_already_registered',
        });
        return false;
      }
      throw err;
    }
  }

  const old = clients.get(deviceId);
  if (old && old.ws !== ws) {
    try {
      old.ws.close(4001, 'Replaced by new connection');
    } catch {}
  }

  const now = Date.now();

  ws.wearable = {
    dbId: device.id,
    deviceId,
    hardwareId,
    authenticatedAt: now,
    lastMessageAt: now,
  };

  clients.set(deviceId, {
    ws,
    ...ws.wearable,
  });

  await db.query(
    `UPDATE wearable_devices
     SET
       hardware_id = COALESCE(hardware_id, ?),
       firmware = ?,
       uptime = ?,
       last_ip = ?,
       last_seen = NOW(),
       last_hello_at = NOW()
     WHERE id = ?`,
    [
      hardwareId,
      firmware || null,
      Number.isFinite(uptimeRaw) ? Math.max(0, Math.round(uptimeRaw)) : null,
      remoteIp(req),
      device.id,
    ],
  );

  json(ws, {
    type: 'hello_ack',
    ok: true,
    device_id: deviceId,
    heartbeat_seconds: (await settings.get()).devices.wearableHeartbeatSeconds,
  });

  /*
   * Limpiar cualquier estado local huérfano antes
   * de reconciliar alertas reales.
   *
   * Esto evita que una alerta TEST permanezca activa
   * si el dispositivo se desconectó antes de recibir CLEAR.
   */
  json(ws, {
    type: 'clear_all',
    reason: 'reconnect_sync',
  });

  /*
   * Después de limpiar todo, restauramos solamente
   * una alerta operacional real que siga pendiente
   * en MariaDB.
   */
  await reconcile(device.id, ws);

  console.log(
    '[wearables] conectado',
    deviceId,
    hardwareId,
    remoteIp(req),
  );

  return true;
}

async function heartbeat(ws, message) {
  const info = ws.wearable;
  if (!info) return;

  info.lastMessageAt = Date.now();

  const current = clients.get(info.deviceId);
  if (current && current.ws === ws) {
    current.lastMessageAt = info.lastMessageAt;
  }

  const batteryRaw = Number(message.battery);
  const voltageRaw = Number(message.battery_voltage);
  const rssiRaw = Number(message.rssi);
  const firmware = String(message.firmware || '').trim().slice(0, 80);
  const uptimeRaw = Number(message.uptime);

  const battery =
    Number.isFinite(batteryRaw)
      ? Math.max(0, Math.min(100, Math.round(batteryRaw)))
      : null;

  const voltage =
    Number.isFinite(voltageRaw) &&
    voltageRaw >= 0 &&
    voltageRaw <= 10
      ? voltageRaw
      : null;

  const rssi =
    Number.isFinite(rssiRaw) &&
    rssiRaw >= -200 &&
    rssiRaw <= 50
      ? Math.round(rssiRaw)
      : null;

  await db.query(
    `UPDATE wearable_devices
     SET
       battery = ?,
       battery_voltage = ?,
       rssi = ?,
       firmware = COALESCE(NULLIF(?, ''), firmware),
       uptime = ?,
       last_seen = NOW(),
       last_heartbeat_at = NOW()
     WHERE id = ?`,
    [
      battery,
      voltage,
      rssi,
      firmware,
      Number.isFinite(uptimeRaw) ? Math.max(0, Math.round(uptimeRaw)) : null,
      info.dbId,
    ],
  );
}

async function acknowledge(ws, message) {
  const info = ws.wearable;
  if (!info) return;

  const alertId = String(message.alert_id || '').trim();

  if (!alertId || alertId.length > 128) {
    error(ws, 'invalid_alert_id', 'alert_id inválido');
    return;
  }

  /*
   * ACK TÉCNICO ÚNICAMENTE.
   * NO cambia estado a picked_up / dispatched.
   */
  const [result] = await db.query(
    `UPDATE wearable_alerts
     SET ack_at = COALESCE(ack_at, NOW())
     WHERE alert_id = ?
       AND wearable_id = ?
       AND estado = 'waiting_pickup'`,
    [alertId, info.dbId],
  );

  if (!result.affectedRows) {
    const [rows] = await db.query(
      `SELECT estado
       FROM wearable_alerts
       WHERE alert_id = ?
         AND wearable_id = ?
       LIMIT 1`,
      [alertId, info.dbId],
    );

    if (!rows.length) {
      error(ws, 'alert_not_found', 'Alerta no encontrada');
      return;
    }

    if (rows[0].estado !== 'waiting_pickup') {
      json(ws, {
        type: 'clear',
        alert_id: alertId,
      });
      return;
    }
  }

  json(ws, {
    type: 'ack_confirmed',
    alert_id: alertId,
  });
}

async function reconcile(wearableId, ws) {
  const [alerts] = await db.query(
    `SELECT
       alert_id,
       pedido_id,
       mesa_numero,
       event_type
     FROM wearable_alerts
     WHERE wearable_id = ?
       AND estado = 'waiting_pickup'
     ORDER BY id ASC
     LIMIT 1`,
    [wearableId],
  );

  const alert = alerts[0];
  if (!alert) return;

  const sent = json(ws, {
    type: 'alert',
    alert_id: alert.alert_id,
    event: alert.event_type,
    order_id: alert.pedido_id,
    table: alert.mesa_numero,
    priority: 'normal',
    reconciled: true,
  });

  if (sent) {
    await db.query(
      `UPDATE wearable_alerts
       SET sent_at = COALESCE(sent_at, NOW())
       WHERE alert_id = ?`,
      [alert.alert_id],
    );
  }
}

async function onMessage(ws, req, raw) {
  let message;

  try {
    message = JSON.parse(raw.toString());
  } catch {
    error(ws, 'invalid_json', 'JSON inválido');
    return;
  }

  if (!message || typeof message !== 'object') {
    error(ws, 'invalid_message', 'Mensaje inválido');
    return;
  }

  if (!ws.wearable) {
    if (message.type !== 'hello') {
      error(ws, 'hello_required', 'Autenticación requerida');
      return;
    }

    const ok = await authenticate(ws, req, message);

    if (!ok) {
      setTimeout(() => {
        try {
          ws.close(4003, 'Unauthorized');
        } catch {}
      }, 150);
    }

    return;
  }

  ws.wearable.lastMessageAt = Date.now();

  switch (message.type) {
    case 'heartbeat':
      await heartbeat(ws, message);
      break;

    case 'ack':
      await acknowledge(ws, message);
      break;

    case 'hello':
      error(ws, 'already_authenticated', 'Dispositivo ya autenticado');
      break;

    default:
      error(ws, 'unknown_message', 'Tipo de mensaje no soportado');
  }
}

function cleanup(ws) {
  const info = ws.wearable;
  if (!info) return;

  const current = clients.get(info.deviceId);

  if (current && current.ws === ws) {
    clients.delete(info.deviceId);
  }

  console.log('[wearables] desconectado', info.deviceId);
}

function attach(server) {
  if (wss) return stop;

  wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_PAYLOAD,
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';

    try {
      pathname = new URL(
        req.url,
        'http://localhost',
      ).pathname;
    } catch {
      socket.destroy();
      return;
    }

    if (pathname !== WS_PATH) {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws, req) => {
    const helloTimer = setTimeout(() => {
      if (!ws.wearable) {
        try {
          ws.close(4002, 'Hello timeout');
        } catch {}
      }
    }, HELLO_TIMEOUT_MS);

    helloTimer.unref?.();

    ws.on('message', (raw) => {
      Promise.resolve(onMessage(ws, req, raw)).catch((err) => {
        console.error('[wearables/message]', err);
        error(ws, 'server_error', 'Error interno');
      });
    });

    ws.on('close', () => {
      clearTimeout(helloTimer);
      cleanup(ws);
    });

    ws.on('error', (err) => {
      console.warn('[wearables/socket]', err.message);
    });

    ws.on('pong', () => {
      if (ws.wearable) {
        ws.wearable.lastMessageAt = Date.now();

        const current = clients.get(ws.wearable.deviceId);
        if (current && current.ws === ws) {
          current.lastMessageAt = ws.wearable.lastMessageAt;
        }
      }
    });
  });

  staleTimer = setInterval(async () => {
    const now = Date.now();
    let timeoutMs = OFFLINE_TIMEOUT_MS;

    try {
      const cfg = await settings.get();
      timeoutMs = cfg.devices.wearableOfflineSeconds * 1000;
    } catch {}

    for (const [deviceId, client] of clients) {
      if (now - client.lastMessageAt > timeoutMs) {
        console.warn('[wearables] heartbeat vencido', deviceId);

        try {
          client.ws.terminate();
        } catch {}

        clients.delete(deviceId);
        continue;
      }

      try {
        client.ws.ping();
      } catch {}
    }
  }, 30000);

  staleTimer.unref?.();

  console.log(
    `[wearables] WebSocket activo en ${WS_PATH}`,
  );

  return stop;
}

function stop() {
  if (staleTimer) {
    clearInterval(staleTimer);
    staleTimer = null;
  }

  for (const client of clients.values()) {
    try {
      client.ws.close(1001, 'Server shutting down');
    } catch {}
  }

  clients.clear();

  if (wss) {
    try {
      wss.close();
    } catch {}
    wss = null;
  }
}

function isOnline(deviceId) {
  const client = clients.get(String(deviceId));
  if (!client) return false;

  return (
    client.ws.readyState === WebSocket.OPEN &&
    Date.now() - client.lastMessageAt <= OFFLINE_TIMEOUT_MS
  );
}

function onlineDeviceIds() {
  return [...clients.keys()].filter(isOnline);
}

function sendToDevice(deviceId, payload) {
  const client = clients.get(String(deviceId));

  if (!client || !isOnline(deviceId)) {
    return false;
  }

  return json(client.ws, payload);
}

function sendAlert(deviceId, alert) {
  return sendToDevice(deviceId, {
    type: 'alert',
    alert_id: alert.alert_id,
    event: alert.event || 'order_ready',
    order_id: alert.order_id ?? null,
    table: alert.table ?? null,
    priority: alert.priority || 'normal',
  });
}

function clearAlert(deviceId, alertId) {
  return sendToDevice(deviceId, {
    type: 'clear',
    alert_id: String(alertId),
  });
}

function clearAll(deviceId) {
  return sendToDevice(deviceId, {
    type: 'clear_all',
  });
}


function disconnectDevice(deviceId, code = 4004, reason = 'Credentials changed') {
  const client = clients.get(String(deviceId));
  if (!client) return false;

  clients.delete(String(deviceId));

  try {
    client.ws.close(code, reason);
  } catch {
    try {
      client.ws.terminate();
    } catch {}
  }

  return true;
}

function sendTest(deviceId, durationMs = 5000) {
  const alertId =
    'TEST-' +
    Date.now().toString(36).toUpperCase() +
    '-' +
    Math.random().toString(36).slice(2, 8).toUpperCase();

  const sent = sendAlert(deviceId, {
    alert_id: alertId,
    event: 'test',
    order_id: null,
    table: null,
    priority: 'normal',
  });

  if (!sent) {
    return {
      ok: false,
      reason: 'offline',
    };
  }

  const timer = setTimeout(() => {
    clearAlert(deviceId, alertId);
  }, Math.max(1000, Math.min(30000, Number(durationMs) || 5000)));

  timer.unref?.();

  return {
    ok: true,
    alert_id: alertId,
  };
}

module.exports = {
  WS_PATH,
  OFFLINE_TIMEOUT_MS,
  attach,
  stop,
  isOnline,
  onlineDeviceIds,
  sendToDevice,
  sendAlert,
  clearAlert,
  clearAll,
  disconnectDevice,
  sendTest,
};
