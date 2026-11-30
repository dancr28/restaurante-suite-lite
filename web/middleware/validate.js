const { fail } = require('../lib/order');
module.exports = function (req, res, next) {
  try {
    req.body ??= {};
    if (
      ['POST', 'PUT', 'PATCH'].includes(req.method) &&
      (!req.body || Array.isArray(req.body) || typeof req.body !== 'object')
    )
      fail('Se requiere un objeto JSON');
    const numbers = new Set([
      'precio',
      'costo',
      'precio_unitario',
      'cantidad',
      'monto',
      'monto_inicial',
      'monto_final_real',
      'total',
      'paga_con',
      'sueldo_base',
      'stock_actual',
      'stock_minimo',
      'costo_unitario',
      'precio_extra',
      'total_propinas',
    ]);
    function visit(obj, depth = 0) {
      if (depth > 12) fail('Datos demasiado anidados');
      if (!obj || typeof obj !== 'object') return;
      for (const [key, value] of Object.entries(obj)) {
        if (typeof value === 'string' && (/[<>]/.test(value) || value.length > 10000))
          fail('Texto inválido en ' + key);
        if (numbers.has(key) && value !== undefined && value !== null) {
          if (
            value === '' ||
            typeof value === 'boolean' ||
            !Number.isFinite(Number(value)) ||
            Number(value) < 0
          )
            fail('Número inválido en ' + key);
        }
        if (typeof value === 'object') visit(value, depth + 1);
      }
    }
    if (req.body.pin !== undefined && req.body.pin !== '' && !/^\d{4}$/.test(String(req.body.pin)))
      fail('El PIN debe contener 4 dígitos');
    visit(req.body);
    next();
  } catch (err) {
    next(err);
  }
};
