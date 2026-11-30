require('dotenv').config();
const app = require('./app');

const PORT = process.env.PORT || 3001;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[RESTAURANTE-SUITE-LITE] Servidor activo en http://0.0.0.0:${PORT}`);
});
