'use strict';
const db = require('../config/db');
const { schema, migrate, validateModule } = require('../lib/settings-schema');
const legacy = require('../lib/settings-legacy');
function parse(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}
async function read(conn) {
  const [rows] = await conn.query(
    "SELECT clave,valor FROM configuracion WHERE clave IN ('integrations_v3','payroll_config')",
  );
  const values = Object.fromEntries(rows.map((row) => [row.clave, parse(row.valor)]));
  return { saved: values.integrations_v3 || {}, payroll: values.payroll_config || {} };
}
async function get(conn = db) {
  const { saved, payroll } = await read(conn);
  return {
    ...migrate(saved, payroll),
    payrollRevision: require('node:crypto')
      .createHash('sha256')
      .update(JSON.stringify(payroll))
      .digest('hex'),
  };
}
function validate(input, current = migrate()) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw Object.assign(Error('Configuración inválida'), { status: 400 });
  const allowed = [
    ...Object.keys(schema),
    'bot',
    'printers',
    'screens',
    'schemaVersion',
    'revision',
    'payrollRevision',
  ];
  for (const key of Object.keys(input))
    if (!allowed.includes(key))
      throw Object.assign(Error('Campo desconocido: ' + key), { status: 400 });
  const value = structuredClone(current);
  for (const module of Object.keys(schema))
    if (input[module] !== undefined)
      value[module] = validateModule(module, input[module], current[module]);
  if (input.bot && !input.whatsapp) {
    const { timeZone, ...bot } = input.bot;
    value.whatsapp = validateModule('whatsapp', bot, current.whatsapp);
  }
  const checked = legacy.validate({
    ...value,
    bot: value.whatsapp,
    printers: input.printers ?? current.printers,
    screens: input.screens ?? current.screens,
  });
  value.printers = checked.printers;
  value.screens = checked.screens;
  value.bot = { ...value.whatsapp, timeZone: value.business.timeZone };
  return value;
}
async function save(input, user) {
  const { transaction } = require('./orders.service');
  return transaction(async (conn) => {
    await conn.query(
      "INSERT IGNORE INTO configuracion(clave,valor) VALUES('integrations_v3','{}')",
    );
    await conn.query("SELECT valor FROM configuracion WHERE clave='integrations_v3' FOR UPDATE");
    const { saved, payroll } = await read(conn);
    const current = migrate(saved, payroll);
    const payrollRevision = require('node:crypto')
      .createHash('sha256')
      .update(JSON.stringify(payroll))
      .digest('hex');
    if (input.payrollRevision && input.payrollRevision !== payrollRevision)
      throw Object.assign(Error('La configuración de nómina cambió. Recarga antes de guardar.'), {
        status: 409,
      });
    if (!Number.isInteger(input?.revision))
      throw Object.assign(
        Error('Revisión de configuración inválida'),
        { status: 400 },
      );

    const submittedModules =
      Object.keys(schema).filter(
        (module) =>
          input[module] !== undefined,
      );

    /*
     * Los clientes antiguos enviaban TODO el documento.
     * Para ellos conservamos control estricto de revisión.
     *
     * La interfaz nueva envía solamente módulos modificados.
     * Esos módulos se mezclan sobre la versión actual protegida
     * por SELECT ... FOR UPDATE.
     */
    const partialModuleSave =
      submittedModules.length > 0 &&
      submittedModules.length < Object.keys(schema).length;

    if (
      input.revision !== current.revision &&
      !partialModuleSave
    )
      throw Object.assign(
        Error('La configuración cambió. Recarga antes de guardar.'),
        { status: 409 },
      );

    const value = validate(input, current);
    if (
      user.rol !== 'admin' &&
      JSON.stringify(value.security) !==
        JSON.stringify(current.security)
    )
      throw Object.assign(
        Error('Solo un administrador puede cambiar permisos y seguridad'),
        { status: 403 },
      );

    const changedModules =
      Object.keys(schema).filter(
        (module) =>
          JSON.stringify(value[module]) !==
          JSON.stringify(current[module]),
      );

    const printersChanged =
      input.printers !== undefined &&
      JSON.stringify(value.printers) !==
        JSON.stringify(current.printers);

    const screensChanged =
      input.screens !== undefined &&
      JSON.stringify(value.screens) !==
        JSON.stringify(current.screens);

    /*
     * Un Guardar sin cambios ya NO:
     * - escribe BD
     * - incrementa revision
     * - genera auditoria falsa
     */
    if (
      changedModules.length === 0 &&
      !printersChanged &&
      !screensChanged
    ) {
      return {
        ...current,
        payrollRevision,
      };
    }

    value.revision =
      current.revision + 1;
    if (saved.schemaVersion !== 4)
      await conn.query(
        "INSERT IGNORE INTO configuracion(clave,valor) VALUES('settings_pre_v4',?)",
        [JSON.stringify({ integrations: saved, payroll })],
      );
    await conn.query("UPDATE configuracion SET valor=? WHERE clave='integrations_v3'", [
      JSON.stringify(value),
    ]);
    if (
      value.attendance.startTime !== current.attendance.startTime ||
      value.attendance.toleranceMinutes !== current.attendance.toleranceMinutes
    ) {
      const updated = {
        ...payroll,
        horario: {
          ...payroll.horario,
          hora_entrada: value.attendance.startTime,
          tolerancia_minutos: value.attendance.toleranceMinutes,
        },
      };
      await conn.query(
        "INSERT INTO configuracion(clave,valor) VALUES('payroll_config',?) ON DUPLICATE KEY UPDATE valor=VALUES(valor)",
        [JSON.stringify(updated)],
      );
    }
    await conn.query('INSERT INTO audit_events(actor,action,details) VALUES(?,?,?)', [
      user.nombre,
      'settings.saved',
      JSON.stringify({
        revision: value.revision,
        modules: changedModules,
      }),
    ]);
    const updatedPayroll =
      value.attendance.startTime !== current.attendance.startTime ||
      value.attendance.toleranceMinutes !== current.attendance.toleranceMinutes
        ? {
            ...payroll,
            horario: {
              ...payroll.horario,
              hora_entrada: value.attendance.startTime,
              tolerancia_minutos: value.attendance.toleranceMinutes,
            },
          }
        : payroll;
    return {
      ...value,
      payrollRevision: require('node:crypto')
        .createHash('sha256')
        .update(JSON.stringify(updatedPayroll))
        .digest('hex'),
    };
  });
}
function client(cfg, user) {
  const out = Object.fromEntries(
    ['business', 'pos', 'orders', 'kds', 'ui'].map((k) => [k, cfg[k]]),
  );
  out.permissions = Object.fromEntries(
    Object.entries(cfg.security)
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => [k, v.includes(user.rol)]),
  );
  out.revision = cfg.revision;
  return out;
}
module.exports = { get, save, validate, defaults: migrate(), schema, client };
