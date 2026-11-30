(function () {
  let sesion = JSON.parse(localStorage.getItem('empleado_sesion') || sessionStorage.getItem('admin_session') || 'null');
  if (!sesion) {
    sesion = { id: 1, nombre: 'Administrador', rol: 'admin' };
    localStorage.setItem('empleado_sesion', JSON.stringify(sesion));
  }

  const currentPath = window.location.pathname;

  const sidebarHTML = `
    <div class="drawer-overlay" id="drawer-overlay" onclick="toggleSidebarGlobal()"></div>
    <div class="sidebar" id="sidebar">
      <div class="sidebar-header">
        <div style="font-size:0.8rem; color:#aaa;">Operador</div>
        <div style="font-size:1.1rem; font-weight:700;">${sesion.nombre}</div>
        <div style="font-size:0.8rem; color:#8E8E93;">Restaurante El Buen Sazón</div>
      </div>
      <div class="sidebar-menu">
        <a href="/pos.html" class="sidebar-item ${currentPath.includes('pos.html') || currentPath === '/' ? 'active' : ''}">
          <span class="material-icons-round">shopping_bag</span> Ventas (POS)
        </a>
        <a href="/historial.html" class="sidebar-item ${currentPath.includes('historial.html') ? 'active' : ''}">
          <span class="material-icons-round">receipt_long</span> Recibos / Historial
        </a>
        <a href="/items.html" class="sidebar-item ${currentPath.includes('items.html') ? 'active' : ''}">
          <span class="material-icons-round">format_list_bulleted</span> Artículos / Catálogo
        </a>
        <a href="/settings.html" class="sidebar-item ${currentPath.includes('settings.html') ? 'active' : ''}">
          <span class="material-icons-round">settings</span> Configuración
        </a>
      </div>
    </div>
  `;

  document.addEventListener('DOMContentLoaded', () => {
    const existingSidebar = document.getElementById('sidebar');
    const existingOverlay = document.getElementById('drawer-overlay');
    if (existingSidebar) existingSidebar.remove();
    if (existingOverlay) existingOverlay.remove();

    document.body.insertAdjacentHTML('afterbegin', sidebarHTML);
  });

  window.toggleSidebarGlobal = function () {
    const sb = document.getElementById('sidebar');
    const ov = document.getElementById('drawer-overlay');
    if (sb && ov) {
      sb.classList.toggle('open');
      ov.classList.toggle('open');
    }
  };
  window.toggleSidebar = window.toggleSidebarGlobal;
})();
