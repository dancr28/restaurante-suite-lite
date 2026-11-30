const runtime = {
  last_seen: 0,
  ip: null,
  device_name: null,
  firmware: null,
  sensor_online: null,
  wifi_rssi: null,
};

const drawerCooldown = new Map();

function touch(req) {
  runtime.last_seen = Date.now();

  runtime.ip = req.headers['x-device-ip'] || req.ip || req.socket?.remoteAddress || null;

  runtime.device_name = req.headers['x-device-name'] || runtime.device_name || null;

  runtime.firmware = req.headers['x-firmware-version'] || runtime.firmware || null;

  if (req.headers['x-sensor-online'] !== undefined) {
    runtime.sensor_online = String(req.headers['x-sensor-online']) === '1';
  }

  const rssi = Number(req.headers['x-wifi-rssi']);

  if (Number.isFinite(rssi)) {
    runtime.wifi_rssi = rssi;
  }
}

function status(offlineSeconds = 7) {
  const age_ms = runtime.last_seen ? Date.now() - runtime.last_seen : null;

  return {
    online: age_ms !== null && age_ms <= offlineSeconds * 1000,

    age_ms,

    ...runtime,
  };
}

function reserveDrawerOpen(userId, cooldownSeconds = 5) {
  const now = Date.now();

  const key = String(userId);

  const until = drawerCooldown.get(key) || 0;

  if (until > now) {
    return false;
  }

  drawerCooldown.set(key, now + Math.max(1, cooldownSeconds) * 1000);

  return true;
}

module.exports = {
  touch,
  status,
  reserveDrawerOpen,
};
