(function () {
  const path = window.location.pathname;
  const links = [
    { href: '/pos.html', icon: 'point_of_sale', label: 'Punto de Venta (POS)' },
    { href: '/items.html', icon: 'restaurant_menu', label: 'Catálogo y Platillos' },
    { href: '/historial.html', icon: 'receipt_long', label: 'Historial de Recibos' },
    { href: '/settings.html', icon: 'settings', label: 'Configuración e Impresión' }
  ];

  const overlay = document.createElement('div');
  overlay.id = 'global-sidebar-backdrop';
  overlay.style.cssText = 'display:none; position:fixed; inset:0; background:rgba(0,0,0,0.65); z-index:9998;';
  overlay.onclick = () => toggleSidebarGlobal(false);

  const aside = document.createElement('aside');
  aside.id = 'global-sidebar-drawer';
  aside.style.cssText = 'position:fixed; top:0; left:-270px; width:260px; height:100vh; background:#16171d; border-right:1px solid #2b2d38; z-index:9999; transition:left 0.22s ease; display:flex; flex-direction:column; padding:16px; box-sizing:border-box;';

  const navHtml = links.map(l => {
    const active = path.endsWith(l.href);
    return `
      <a href="${l.href}" style="display:flex; align-items:center; gap:12px; padding:12px 14px; border-radius:10px; text-decoration:none; margin-bottom:6px; font-weight:600; font-size:0.92rem; color:${active ? '#0d1117' : '#e2e8f0'}; background:${active ? '#A8C7FA' : 'transparent'};">
        <span class="material-icons-round" style="font-size:20px;">${l.icon}</span>
        <span>${l.label}</span>
      </a>
    `;
  }).join('');

  aside.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; padding-bottom:14px; border-bottom:1px solid #2b2d38; margin-bottom:14px;">
      <div>
        <div style="font-weight:800; color:#A8C7FA; font-size:1rem;">Restaurante Suite Lite</div>
        <div style="font-size:0.75rem; color:#888;">Sistema POS & Impresión</div>
      </div>
      <button onclick="toggleSidebarGlobal(false)" style="background:none; border:none; color:#aaa; cursor:pointer;">
        <span class="material-icons-round">close</span>
      </button>
    </div>
    <nav style="flex:1;">${navHtml}</nav>
    <div style="font-size:0.75rem; color:#666; border-top:1px solid #2b2d38; padding-top:10px;">
      Versión 1.0.0 • Operación Local
    </div>
  `;

  document.addEventListener('DOMContentLoaded', () => {
    document.body.appendChild(overlay);
    document.body.appendChild(aside);
  });

  window.toggleSidebarGlobal = function (force) {
    const open = typeof force === 'boolean' ? force : aside.style.left !== '0px';
    aside.style.left = open ? '0px' : '-270px';
    overlay.style.display = open ? 'block' : 'none';
  };
})();
