const { randomUUID } = require('node:crypto');

const db = require('../config/db');
const { encrypt, decrypt } = require('../lib/kds-secret');

function isPrivateIpv4(host) {
  const parts = String(host).split('.').map(Number);

  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255))
    return false;

  if (parts[0] === 10) return true;

  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) {
    return true;
  }

  if (parts[0] === 192 && parts[1] === 168) {
    return true;
  }

  if (parts[0] === 127) {
    return true;
  }
  if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
    return true;
  }

  return false;
}

function validateHost(host) {
  const value = String(host || '').trim();

  if (!value) {
    throw new Error('Host KDS requerido');
  }

  if (isPrivateIpv4(value)) {
    return value;
  }

  if (/^[a-zA-Z0-9.-]+\.local$/.test(value)) {
    return value;
  }

  throw new Error('El KDS debe usar una IP privada o un nombre .local');
}

function validatePort(port) {
  const n = Number(port);

  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('Puerto KDS inválido');
  }

  return n;
}

async function requestKds(screen, pathname, options = {}) {
  const host = validateHost(screen.host);
  const port = validatePort(screen.port);

  const secret = decrypt(screen.secret_ciphertext);

  const controller = new AbortController();

  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs || (await require('./settings.service').get()).devices.requestTimeoutMs,
  );

  try {
    const response = await fetch(`http://${host}:${port}${pathname}`, {
      method: options.method || 'GET',

      headers: {
        Authorization: `Bearer ${secret}`,

        ...(options.body !== undefined
          ? {
              'Content-Type': 'application/json',

              'Content-Length': String(Buffer.byteLength(options.body, 'utf8')),
            }
          : {}),
      },
      body: options.body || undefined,
      signal: controller.signal,
    });

    let json = null;

    try {
      json = await response.json();
    } catch {
      json = null;
    }

    return {
      ok: response.ok,
      status: response.status,
      json,
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function listScreens() {
  const [rows] = await db.query(`
    SELECT
      id,
      nombre,
      host,
      port,
      enabled,
      preparation_group_id,
      verified_station_id,
      protocol_version,
      last_health_at,
      last_health_ok,
      last_pending_events,
      last_send_at,
      last_error,
      created_at,
      updated_at
    FROM kds_screens
    ORDER BY nombre
  `);

  return rows.map((row) => ({
    ...row,
    hasPairingKey: true,
  }));
}

async function getScreen(id) {
  const [rows] = await db.query(
    `
    SELECT *
    FROM kds_screens
    WHERE id=?
    LIMIT 1
    `,
    [id],
  );

  return rows[0] || null;
}

async function createScreen(data) {
  const id = randomUUID();

  const nombre = String(data.nombre || '').trim();
  const host = validateHost(data.host);
  const port = validatePort(data.port || 8080);

  const pairingKey = String(data.pairingKey || '').trim();

  const preparationGroupId = data.preparation_group_id
    ? String(data.preparation_group_id).trim()
    : null;

  if (!nombre) {
    throw new Error('Nombre requerido');
  }

  if (!pairingKey) {
    throw new Error('Clave de vinculación requerida');
  }

  const secretCiphertext = encrypt(pairingKey);

  await db.query(
    `
    INSERT INTO kds_screens(
      id,
      nombre,
      host,
      port,
      secret_ciphertext,
      enabled,
      preparation_group_id
    )
    VALUES(?,?,?,?,?,?,?)
    `,
    [id, nombre, host, port, secretCiphertext, data.enabled !== false, preparationGroupId],
  );

  return getScreen(id);
}

async function updateScreen(id, data) {
  const current = await getScreen(id);

  if (!current) {
    throw new Error('Pantalla KDS no encontrada');
  }

  const nombre = data.nombre !== undefined ? String(data.nombre).trim() : current.nombre;

  const host = data.host !== undefined ? validateHost(data.host) : current.host;

  const port = data.port !== undefined ? validatePort(data.port) : current.port;

  const enabled = data.enabled !== undefined ? Boolean(data.enabled) : Boolean(current.enabled);

  const preparationGroupId =
    data.preparation_group_id !== undefined
      ? data.preparation_group_id
        ? String(data.preparation_group_id).trim()
        : null
      : current.preparation_group_id;

  let secretCiphertext = current.secret_ciphertext;

  if (data.pairingKey !== undefined && String(data.pairingKey).trim()) {
    secretCiphertext = encrypt(String(data.pairingKey).trim());
  }

  await db.query(
    `
    UPDATE kds_screens
    SET
      nombre=?,
      host=?,
      port=?,
      secret_ciphertext=?,
      enabled=?,
      preparation_group_id=?
    WHERE id=?
    `,
    [nombre, host, port, secretCiphertext, enabled, preparationGroupId, id],
  );

  return getScreen(id);
}

async function deleteScreen(id) {
  await db.query(
    `
    DELETE FROM kds_screens
    WHERE id=?
    `,
    [id],
  );
}

async function testConnection(id) {
  const screen = await getScreen(id);

  if (!screen) {
    throw new Error('Pantalla KDS no encontrada');
  }

  try {
    const result = await requestKds(screen, '/v1/health', {
      timeoutMs: 3000,
    });

    if (result.status === 401) {
      await db.query(
        `
        UPDATE kds_screens
        SET
          last_health_at=NOW(),
          last_health_ok=FALSE,
          last_error=?
        WHERE id=?
        `,
        ['Clave de vinculación incorrecta', id],
      );

      return {
        ok: false,
        type: 'unauthorized',
        message: 'Clave de vinculación incorrecta',
      };
    }

    if (!result.ok) {
      const message = `KDS respondió HTTP ${result.status}`;

      await db.query(
        `
        UPDATE kds_screens
        SET
          last_health_at=NOW(),
          last_health_ok=FALSE,
          last_error=?
        WHERE id=?
        `,
        [message, id],
      );

      return {
        ok: false,
        type: 'http',
        message,
        status: result.status,
      };
    }

    const health = result.json || {};

    await db.query(
      `
      UPDATE kds_screens
      SET
        verified_station_id=?,
        protocol_version=?,
        last_health_at=NOW(),
        last_health_ok=TRUE,
        last_pending_events=?,
        last_error=NULL
      WHERE id=?
      `,
      [health.stationId || null, health.protocolVersion || null, health.pendingEvents ?? null, id],
    );

    return {
      ok: true,
      stationId: health.stationId || null,
      protocolVersion: health.protocolVersion || null,
      pendingEvents: health.pendingEvents ?? null,
      raw: health,
    };
  } catch (err) {
    const message = err.name === 'AbortError' ? 'Tiempo de espera agotado' : err.message;

    await db.query(
      `
      UPDATE kds_screens
      SET
        last_health_at=NOW(),
        last_health_ok=FALSE,
        last_error=?
      WHERE id=?
      `,
      [message.slice(0, 500), id],
    );

    return {
      ok: false,
      type: 'network',
      message,
    };
  }
}

module.exports = {
  listScreens,
  getScreen,
  createScreen,
  updateScreen,
  deleteScreen,
  testConnection,
  requestKds,
};
