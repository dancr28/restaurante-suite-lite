'use strict';

const crypto = require('crypto');

const tests = new Map();

function now() {
  return Date.now();
}

function normalize(stationId) {
  const id = Number(stationId);
  return Number.isInteger(id) && id > 0 ? id : null;
}

function cleanupOne(stationId) {
  const id = normalize(stationId);
  if (!id) return null;

  const current = tests.get(id);
  if (!current) return null;

  if (current.estado === 'waiting' && current.expires_at_ms <= now()) {
    current.estado = 'expired';
    current.updated_at_ms = now();
  }

  return current;
}

function publicState(value) {
  if (!value) {
    return { estado: 'idle' };
  }

  return {
    test_id: value.test_id,
    estado: value.estado,
    detected_uid: value.detected_uid || null,
    created_at: new Date(value.created_at_ms).toISOString(),
    expires_at: new Date(value.expires_at_ms).toISOString(),
    updated_at: new Date(value.updated_at_ms).toISOString(),
  };
}

function start(stationId, ttlMs = 45000) {
  const id = normalize(stationId);
  if (!id) throw new Error('station_id inválido');

  const current = cleanupOne(id);
  if (current && current.estado === 'waiting') {
    return publicState(current);
  }

  const t = now();
  const value = {
    test_id: `RFIDTEST-${crypto.randomUUID()}`,
    station_id: id,
    estado: 'waiting',
    detected_uid: null,
    created_at_ms: t,
    expires_at_ms: t + Math.max(10000, Math.min(120000, Number(ttlMs) || 45000)),
    updated_at_ms: t,
  };

  tests.set(id, value);
  return publicState(value);
}

function status(stationId) {
  return publicState(cleanupOne(stationId));
}

function capture(stationId, uid) {
  const id = normalize(stationId);
  const current = cleanupOne(id);

  if (!current || current.estado !== 'waiting') {
    return null;
  }

  current.estado = 'detected';
  current.detected_uid = String(uid || '');
  current.updated_at_ms = now();

  return publicState(current);
}

function cancel(stationId) {
  const id = normalize(stationId);
  if (!id) return false;

  const current = cleanupOne(id);
  if (!current) return false;

  if (current.estado === 'waiting') {
    current.estado = 'cancelled';
    current.updated_at_ms = now();
  }

  return true;
}

module.exports = {
  start,
  status,
  capture,
  cancel,
};
