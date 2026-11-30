const express = require('express');
const path = require('path');
const env = require('./config/env');

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

// Redirecciones de navegación
app.get('/', (req, res) => res.redirect('/pos.html'));
app.get('/admin.html', (req, res) => res.redirect('/historial.html'));
app.get('/receipts.html', (req, res) => res.redirect('/historial.html'));
app.get('/recibos.html', (req, res) => res.redirect('/historial.html'));
app.get('/dashboard.html', (req, res) => res.redirect('/historial.html'));
app.get('/shifts.html', (req, res) => res.redirect('/pos.html'));

// Rutas Esenciales Restaurante Suite Lite
app.use('/api/pos', require('./routes/pos.routes'));
app.use('/api/items', require('./routes/items.routes'));
app.use('/api/settings', require('./routes/settings.routes'));
app.use('/api/receipts', require('./routes/receipts.routes'));

// Endpoints auxiliares para que settings.html y pos.html carguen sin alertas 404
app.get('/api/runtime-settings', (req, res) => {
  res.json({
    business: { name: 'Restaurante El Buen Sazón', phone: '3312345678', address: 'Av. Principal #120, Centro', footer: '¡Gracias por su preferencia!' },
    orders: { dineIn: true, takeout: true, delivery: true },
    pos: { allowAnonymous: true, requireName: false, requirePhone: false },
    security: {}
  });
});

app.use('/api/devices', (req, res) => {
  if (req.path.includes('schema')) return res.json({ fields: [], sections: [] });
  res.json([]);
});
app.use('/api/wearables', (req, res) => res.json([]));
app.use('/api/mercadopago', (req, res) => res.json({ connected: false, terminals: [] }));
app.use('/api/whatsapp', (req, res) => res.json({ connected: false, consultations: [] }));
app.use('/api/kds', (req, res) => res.json([]));
app.use('/api/print-jobs', (req, res) => res.json([]));
app.use('/api/audit', (req, res) => res.json([]));

module.exports = app;
