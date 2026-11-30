'use strict';

const { randomUUID } = require('node:crypto');
const db = require('../config/db');
const ws = require('./wearable-ws.service');

function clean(value, max = 100) {
  return String(value ?? '').trim().slice(0, max);
}

async function resolveOrder(conn, pedidoId) {
  const [[order]] = await conn.query(
    `SELECT
       id,
       mesa_numero,
       mesero,
       mesero_secundario,
       tipo_servicio,
       estado,
       estado_despacho
     FROM pedidos
     WHERE id = ?
     LIMIT 1`,
    [pedidoId],
  );

  if (!order) {
    return { ok: false, reason: 'order_not_found' };
  }

  const waiterNames = [
    clean(order.mesero),
    clean(order.mesero_secundario),
  ].filter(Boolean);

  if (!waiterNames.length) {
    return { ok: false, reason: 'waiter_not_set', order };
  }

  let user = null;

  for (const name of waiterNames) {
    const [users] = await conn.query(
      `SELECT id, nombre, rol
       FROM usuarios
       WHERE activo = TRUE
         AND rol IN ('mesero', 'admin')
         AND LOWER(TRIM(nombre)) = LOWER(TRIM(?))
       ORDER BY id
       LIMIT 2`,
      [name],
    );

    if (users.length === 1) {
      user = users[0];
      break;
    }
  }

  if (!user) {
    return { ok: false, reason: 'waiter_not_resolved', order };
  }

  const [[device]] = await conn.query(
    `SELECT *
     FROM wearable_devices
     WHERE usuario_id = ?
       AND activo = TRUE
     LIMIT 1`,
    [user.id],
  );

  if (!device) {
    return {
      ok: false,
      reason: 'wearable_not_assigned',
      order,
      user,
    };
  }

  return { ok: true, order, user, device };
}

async function sendHead(wearableId) {
  const [[row]] = await db.query(
    `SELECT
       a.*,
       d.device_id
     FROM wearable_alerts a
     JOIN wearable_devices d ON d.id = a.wearable_id
     WHERE a.wearable_id = ?
       AND a.estado = 'waiting_pickup'
     ORDER BY a.id ASC
     LIMIT 1`,
    [wearableId],
  );

  if (!row) {
    return { ok: true, sent: false, reason: 'empty' };
  }

  const sent = ws.sendAlert(row.device_id, {
    alert_id: row.alert_id,
    event: row.event_type,
    order_id: row.pedido_id,
    table: row.mesa_numero,
    priority: 'normal',
  });

  if (sent) {
    await db.query(
      `UPDATE wearable_alerts
       SET sent_at = COALESCE(sent_at, NOW())
       WHERE id = ?`,
      [row.id],
    );
  }

  return {
    ok: true,
    sent,
    alert_id: row.alert_id,
    device_id: row.device_id,
  };
}

async function triggerForOrder(pedidoId, meta = {}) {
  pedidoId = Number(pedidoId);

  if (!Number.isInteger(pedidoId) || pedidoId <= 0) {
    return { ok: false, reason: 'invalid_order' };
  }

  const conn = await db.getConnection();

  try {
    await conn.beginTransaction();

    const resolved = await resolveOrder(conn, pedidoId);

    if (!resolved.ok) {
      await conn.rollback();
      return resolved;
    }

    const { order, user, device } = resolved;

    const [[existing]] = await conn.query(
      `SELECT *
       FROM wearable_alerts
       WHERE pedido_id = ?
         AND estado = 'waiting_pickup'
       ORDER BY id DESC
       LIMIT 1
       FOR UPDATE`,
      [pedidoId],
    );

    let alert = existing;

    if (!alert) {
      const alertId =
        `ALERT-P${pedidoId}-` +
        `${Date.now().toString(36).toUpperCase()}-` +
        randomUUID().slice(0, 8).toUpperCase();

      const [result] = await conn.query(
        `INSERT INTO wearable_alerts(
           alert_id,
           pedido_id,
           kitchen_ticket_id,
           usuario_id,
           wearable_id,
           mesa_numero,
           event_type,
           estado
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting_pickup')`,
        [
          alertId,
          pedidoId,
          meta.kitchen_ticket_id || null,
          user.id,
          device.id,
          clean(order.mesa_numero, 50) || null,
          clean(meta.event_type || 'kds_dispatch', 64),
        ],
      );

      const [[created]] = await conn.query(
        'SELECT * FROM wearable_alerts WHERE id = ?',
        [result.insertId],
      );

      alert = created;
    }

    await conn.commit();

    const delivery = await sendHead(device.id);

    return {
      ok: true,
      created: !existing,
      alert_id: alert.alert_id,
      pedido_id: pedidoId,
      wearable_id: device.id,
      device_id: device.device_id,
      usuario_id: user.id,
      waiter: user.nombre,
      ...delivery,
    };
  } catch (err) {
    try {
      await conn.rollback();
    } catch {}
    throw err;
  } finally {
    conn.release();
  }
}

async function afterPickup(wearableId) {
  return sendHead(Number(wearableId));
}

async function cancelAlert(alertId) {
  const [[alert]] = await db.query(
    `SELECT a.*, d.device_id
     FROM wearable_alerts a
     JOIN wearable_devices d ON d.id = a.wearable_id
     WHERE a.alert_id = ?
     LIMIT 1`,
    [clean(alertId, 128)],
  );

  if (!alert) {
    return { ok: false, reason: 'not_found' };
  }

  if (alert.estado === 'waiting_pickup') {
    await db.query(
      `UPDATE wearable_alerts
       SET estado = 'cancelled', closed_at = NOW()
       WHERE id = ?
         AND estado = 'waiting_pickup'`,
      [alert.id],
    );
  }

  ws.clearAlert(alert.device_id, alert.alert_id);

  const timer = setTimeout(() => {
    afterPickup(alert.wearable_id).catch((err) =>
      console.warn('[wearables/next-alert]', err.message),
    );
  }, 350);

  timer.unref?.();

  return { ok: true, alert_id: alert.alert_id };
}

module.exports = {
  resolveOrder,
  triggerForOrder,
  sendHead,
  afterPickup,
  cancelAlert,
};
