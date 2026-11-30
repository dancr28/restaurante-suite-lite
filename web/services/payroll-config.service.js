const db = require('../config/db');

const DEFAULT_CONFIG = {
  horario: {
    hora_entrada: '07:30',
    tolerancia_minutos: 5,
    penalizacion_por_minuto: 1,
  },

  distribucion_propinas: {
    meseros: 70,
    cocina: 20,
    repartidores: 10,
  },

  ponderacion_meseros: {
    base: 50,
    puntualidad: 30,
    mesas: 20,
  },

  // PAYROLL_TIP_POINTS_CONFIG_T1
  metodo_propinas: 'ponderacion',

  puntos_propinas: {
    roles: {
      mesero: 10,
      cocina: 8,
      repartidor: 6,
      empleado: 0,
      admin: 0,
    },

    empleados: {},
  },

  comisiones: {
    postre: 4,
  },
};

function combinar(defaults, saved = {}) {
  return {
    horario: {
      ...defaults.horario,
      ...(saved.horario || {}),
    },

    distribucion_propinas: {
      ...defaults.distribucion_propinas,
      ...(saved.distribucion_propinas || {}),
    },

    ponderacion_meseros: {
      ...defaults.ponderacion_meseros,
      ...(saved.ponderacion_meseros || {}),
    },

    metodo_propinas:
      saved.metodo_propinas === 'puntos'
        ? 'puntos'
        : (
            defaults.metodo_propinas === 'puntos'
              ? 'puntos'
              : 'ponderacion'
          ),

    puntos_propinas: {
      roles: {
        ...(defaults.puntos_propinas?.roles || {}),
        ...(saved.puntos_propinas?.roles || {}),
      },

      empleados: {
        ...(defaults.puntos_propinas?.empleados || {}),
        ...(saved.puntos_propinas?.empleados || {}),
      },
    },

    comisiones: {
      ...defaults.comisiones,
      ...(saved.comisiones || {}),
    },
  };
}

async function getConfig() {
  const [[row]] = await db.query("SELECT valor FROM configuracion WHERE clave = 'payroll_config'");

  if (!row) {
    return structuredClone(DEFAULT_CONFIG);
  }

  try {
    const saved = typeof row.valor === 'string' ? JSON.parse(row.valor) : row.valor;

    return combinar(DEFAULT_CONFIG, saved);
  } catch (err) {
    console.error('[payroll-config] Configuración inválida:', err);
    return structuredClone(DEFAULT_CONFIG);
  }
}

async function saveConfig(config) {
  /*
   * PAYROLL_TIP_POINTS_PRESERVE_T1
   *
   * Formularios antiguos no conocen
   * metodo_propinas ni puntos_propinas.
   * Se conservan al guardar configuración general.
   */
  const current =
    await getConfig();

  config =
    combinar(
      current,
      config || {},
    );

  require('../lib/settings-schema').validateModule('attendance', {
    startTime: config.horario?.hora_entrada,
    toleranceMinutes: config.horario?.tolerancia_minutos,
  });
  await require('./orders.service').transaction(async (conn) => {
    await conn.query(
      "INSERT IGNORE INTO configuracion(clave,valor) VALUES('integrations_v3','{}')",
    );
    const [[row]] = await conn.query(
      "SELECT valor FROM configuracion WHERE clave='integrations_v3' FOR UPDATE",
    );
    await conn.query(
      "INSERT INTO configuracion(clave,valor) VALUES('payroll_config',?) ON DUPLICATE KEY UPDATE valor=VALUES(valor)",
      [JSON.stringify(config)],
    );
    const saved = typeof row.valor === 'string' ? JSON.parse(row.valor) : row.valor;
    saved.revision = (saved.revision || 0) + 1;
    await conn.query("UPDATE configuracion SET valor=? WHERE clave='integrations_v3'", [
      JSON.stringify(saved),
    ]);
  });

  return config;
}

function horaAMinutos(hora) {
  const [h, m] = String(hora || '07:30')
    .split(':')
    .map(Number);

  return h * 60 + m;
}

function calcularPuntualidad(horaReal, config) {
  if (!horaReal) {
    return {
      minutos_retardo: 0,
      factor: 1,
      porcentaje: 100,
      estado: 'sin_registro',
    };
  }

  const horaTexto = typeof horaReal === 'string' ? horaReal : String(horaReal);

  const partes = horaTexto.split(':');

  const minutosLlegada = Number(partes[0]) * 60 + Number(partes[1]);

  const minutosObjetivo = horaAMinutos(config.horario.hora_entrada);

  const minutosRetardo = Math.max(0, minutosLlegada - minutosObjetivo);

  const penalizacionPorMinuto = Number(config.horario.penalizacion_por_minuto || 1);

  const porcentaje = Math.max(0, 100 - minutosRetardo * penalizacionPorMinuto);

  const tolerancia = Number(config.horario.tolerancia_minutos || 0);

  let estado = 'puntual';

  if (minutosRetardo > 0 && minutosRetardo <= tolerancia) {
    estado = 'tolerancia';
  } else if (minutosRetardo > tolerancia) {
    estado = 'retardo';
  }

  return {
    minutos_retardo: minutosRetardo,
    factor: porcentaje / 100,
    porcentaje,
    estado,
  };
}

module.exports = {
  DEFAULT_CONFIG,
  getConfig,
  saveConfig,
  calcularPuntualidad,
};
