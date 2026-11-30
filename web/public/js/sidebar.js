async function renderSidebarGlobal() {
  if (window.restaurantReady) {
    try { await window.restaurantReady; } catch (_) {}
  }
  if (document.getElementById('global-sidebar-drawer')) return;

  const nombreNegocio = window.restaurantSettings?.business?.name || 'Restaurante Suite Lite';
  const path = window.location.pathname;

  const drawer = document.createElement('div');
  drawer.id = 'global-sidebar-drawer';
  drawer.innerHTML = `
    <div class="drawer-overlay" id="sidebar-overlay" onclick="toggleSidebarGlobal()"></div>
    <aside class="sidebar" id="main-sidebar">
      <div class="sidebar-header">
        <h3 style="margin:0; color:#A8C7FA;">${nombreNegocio}</h3>
        <span style="font-size:0.8rem; color:#aaa;">Punto de Venta v1.0</span>
      </div>
      <div class="sidebar-menu">
        <div style="padding:8px 14px 4px;color:#6f7688;font-size:.66rem;font-weight:800;letter-spacing:.08em">OPERACIÓN</div>
        <a href="/pos.html" class="sidebar-item ${path.includes('pos') || path === '/' ? 'active' : ''}">
          <span class="material-icons-round">point_of_sale</span> Punto de Venta (POS)
        </a>
        <a href="/historial.html" class="sidebar-item ${path.includes('historial') ? 'active' : ''}">
          <span class="material-icons-round">receipt_long</span> Historial de Ventas
        </a>

        <div style="padding:12px 14px 4px;color:#6f7688;font-size:.66rem;font-weight:800;letter-spacing:.08em">GESTIÓN Y SISTEMA</div>
        <a href="/items.html" class="sidebar-item ${path.includes('item') ? 'active' : ''}">
          <span class="material-icons-round">restaurant_menu</span> Catálogo de Productos
        </a>
        <a href="/settings.html" class="sidebar-item ${path.includes('setting') ? 'active' : ''}">
          <span class="material-icons-round">settings</span> Configuración e Impresión
        </a>
      </div>
    </aside>
  `;
  document.body.appendChild(drawer);
}

function toggleSidebarGlobal() {
  const sb = document.getElementById('main-sidebar');
  const ov = document.getElementById('sidebar-overlay');
  if (sb && ov) {
    sb.classList.toggle('open');
    ov.classList.toggle('open');
  }
}

document.addEventListener('DOMContentLoaded', renderSidebarGlobal);
