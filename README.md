# Restaurante Suite Lite

Sistema Punto de Venta (POS) tactil y autonomo para restaurantes. Gestiona plano de mesas, catalogo de productos, comandas por tiempos, liquidacion de cobros e impresion termica directa mediante protocolo ESC/POS sobre sockets TCP/IP (puerto 9100).

## Stack Tecnologico
- Backend: Node.js + Express.js (Puerto 3001)
- Base de Datos: MariaDB 10.11 (Puerto 3307)
- Frontend: HTML5, CSS3 y JavaScript Vanilla
- Impresion: Motor nativo ESC/POS sobre red TCP/IP con cola asincrona
- Infraestructura: Docker & Docker Compose

## Despliegue Rapido
1. Copiar variables de entorno: cp .env.example .env
2. Levantar servicios: docker compose up -d --build
3. Abrir en el navegador: http://localhost:3001/pos.html
