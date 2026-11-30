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

// Endpoints auxiliares para evitar alertas 404 en la vista de configuración
app.get('/api/devices', (req, res) => res.json([]));
app.get('/api/wearables', (req, res) => res.json([]));
app.get('/api/mercadopago/status', (req, res) => res.json({ connected: false }));
app.get('/api/whatsapp/status', (req, res) => res.json({ connected: false }));
app.get('/api/kds/screens', (req, res) => res.json([]));

module.exports = app;
