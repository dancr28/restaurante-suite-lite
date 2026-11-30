const db = require('../config/db'),
  queue = require('./print-queue.service');
const names = {
  imprimirComandaCocina: 'kitchen',
  imprimirCancelacionCocina: 'cancel',
  imprimirReciboCobro: 'receipt',
  imprimirReciboNomina: 'payroll',
  imprimirReciboPropinas: 'tips',
  imprimirPagarePrestamo: 'loan_agreement',
  imprimirAbonoPrestamo: 'loan_payment',
  imprimirEstadoPrestamo: 'loan_statement',
  imprimirConsumoEmpleado: 'employee_charge',
  imprimirPrecuenta: 'prebill',
  imprimirTicketReembolso: 'refund',
  imprimirReporteCorteZ: 'shift',
  imprimirTestPrueba: 'test',
  abrirCajonDinero: 'drawer',
};
module.exports = Object.fromEntries(
  Object.entries(names).map(([name, kind]) => [name, (data = {}) => queue.enqueue(db, kind, data)]),
);
