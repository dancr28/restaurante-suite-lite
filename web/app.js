const express = require('express');
const app = express();
const path = require('path');

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.redirect('/pos.html');
});

app.get('/api/devices', (req, res) => res.json([]));
app.get('/api/devices/*', (req, res) => res.json([]));
app.get('/api/wearables*', (req, res) => res.json([]));
app.get('/api/mercadopago*', (req, res) => res.json([]));
app.get('/api/whatsapp*', (req, res) => res.json([]));
app.get('/api/kds*', (req, res) => res.json([]));


app.get('/admin.html', (req, res) => res.redirect('/historial.html'));
app.get('/receipts.html', (req, res) => res.redirect('/historial.html'));
app.get('/recibos.html', (req, res) => res.redirect('/historial.html'));
app.get('/dashboard.html', (req, res) => res.redirect('/historial.html'));
app.get('/shifts.html', (req, res) => res.redirect('/pos.html'));


// Carga de Rutas Principales del Punto de Venta
app.use('/api/pos', require('./routes/pos.routes'));
app.use('/api/items', require('./routes/items.routes'));
app.use('/api/settings', require('./routes/settings.routes'));
app.use('/api/receipts', require('./routes/receipts.routes'));

module.exports = app;
