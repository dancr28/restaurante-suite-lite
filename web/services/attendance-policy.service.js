const db = require('../config/db');
const settings = require('./settings.service');
async function checkMethod(method) {
  const { attendance } = await settings.get();
  if (attendance.method !== 'both' && attendance.method !== method)
    throw Object.assign(Error('Método de marcaje deshabilitado'), { status: 403 });
}
async function checkExit(userId) {
  const { attendance } = await settings.get();
  if (!attendance.minPunchSeconds) return;
  const [[row]] = await db.query(
    'SELECT TIMESTAMPDIFF(SECOND,TIMESTAMP(fecha,hora_entrada),NOW()) AS elapsed FROM asistencias WHERE usuario_id=? AND fecha=CURDATE() AND hora_entrada IS NOT NULL ORDER BY id DESC LIMIT 1',
    [userId],
  );
  if (row && row.elapsed < attendance.minPunchSeconds)
    throw Object.assign(Error('Espera antes de registrar otra marcación'), { status: 409 });
}
module.exports = { checkMethod, checkExit };
