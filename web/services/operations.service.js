const { createHash } = require('node:crypto');
const { fail } = require('../lib/order');
async function begin(conn, key, body) {
  if (!key) return null;
  if (!/^[a-zA-Z0-9:_-]{8,150}$/.test(key)) fail('Clave de operación inválida');
  const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  await conn.query('INSERT IGNORE INTO operation_keys(operation_key,request_hash) VALUES(?,?)', [
    key,
    hash,
  ]);
  const [[row]] = await conn.query(
    'SELECT * FROM operation_keys WHERE operation_key=? FOR UPDATE',
    [key],
  );
  if (row.request_hash !== hash) fail('La clave de operación ya pertenece a otro contenido', 409);
  return row.response ? JSON.parse(row.response) : null;
}
async function finish(conn, key, response) {
  if (key)
    await conn.query('UPDATE operation_keys SET response=? WHERE operation_key=?', [
      JSON.stringify(response),
      key,
    ]);
  return response;
}
async function audit(conn, user, action, id, details = {}) {
  await conn.query('INSERT INTO audit_events(actor,action,entity_id,details) VALUES(?,?,?,?)', [
    user.nombre || 'Sistema',
    action,
    String(id),
    JSON.stringify(details),
  ]);
}
async function kitchen(conn, id, payload) {
  await conn.query('INSERT INTO kitchen_tickets(pedido_id,payload) VALUES(?,?)', [
    id,
    JSON.stringify(payload),
  ]);
}
module.exports = { begin, finish, audit, kitchen };
