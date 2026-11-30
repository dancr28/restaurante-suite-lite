"use strict";

/*
 * PAYROLL_LIQUIDATION_ENGINE_R1
 *
 * Reglas:
 *
 * 1. Sueldo y propinas son conceptos independientes.
 *
 * 2. Las propinas se calculan por día.
 *
 * 3. La propina de sábado pertenece solamente
 *    a quienes trabajaron sábado, pero su fecha
 *    de entrega es domingo.
 *
 * 4. Las distribuciones diarias se persisten.
 *    Una vez creadas no se recalculan silenciosamente.
 *
 * 5. La liquidación salarial usa un único cálculo
 *    para preview y pago.
 *
 * 6. Préstamos se descuentan antes de consumos.
 */

const {
  getConfig,
  calcularPuntualidad,
} =
  require("./payroll-config.service");

const loanService =
  require("./payroll-loan.service");

const chargeService =
  require("./payroll-charge.service");

const {
  parseISO,
  iso,
  addDays,
  normalizeFrequency,
  normalizePayDay,
} =
  require("./payroll-period.service");


/*
 * PAYROLL_R1_1_CUTOVER
 *
 * Inicio oficial del nuevo motor:
 * 2026-10-05
 */
const DEFAULT_CUTOVER_DATE =
  "2026-10-05";


async function getCutoverDate(
  conn
) {
  const [[row]] =
    await conn.query(
      `
        SELECT valor
        FROM configuracion
        WHERE clave =
          'payroll_r1_cutover'
        LIMIT 1
      `
    );


  let value =
    DEFAULT_CUTOVER_DATE;


  if (row?.valor) {
    try {
      const parsed =
        typeof row.valor ===
          "string"
          ? JSON.parse(
              row.valor
            )
          : row.valor;


      value =
        String(
          parsed?.date ||
          DEFAULT_CUTOVER_DATE
        );

    } catch (_) {
      value =
        DEFAULT_CUTOVER_DATE;
    }
  }


  parseISO(
    value
  );


  return value;
}


function periodEligible(
  period,
  referenceISO,
  cutoverISO
) {
  return Boolean(
    period &&
    period.fecha_pago >=
      cutoverISO &&
    period.fecha_pago <=
      referenceISO
  );
}


async function loadDeductionState(
  conn,
  employeeId
) {
  const [loans] =
    await conn.query(
      `
        SELECT
          id,
          balance,
          installment_amount

        FROM payroll_loans

        WHERE
          employee_id = ?
          AND status =
            'active'
          AND balance > 0

        ORDER BY
          created_at ASC,
          id ASC
      `,
      [
        employeeId,
      ]
    );


  const [charges] =
    await conn.query(
      `
        SELECT
          id,
          remaining_amount

        FROM payroll_employee_charges

        WHERE
          employee_id = ?
          AND status =
            'pending'
          AND remaining_amount > 0

        ORDER BY
          created_at ASC,
          id ASC
      `,
      [
        employeeId,
      ]
    );


  return {
    loans:
      loans.map(
        (x) => ({
          id:
            Number(
              x.id
            ),

          balance:
            money(
              x.balance
            ),

          installment_amount:
            money(
              x.installment_amount
            ),
        })
      ),

    charges:
      charges.map(
        (x) => ({
          id:
            Number(
              x.id
            ),

          remaining_amount:
            money(
              x.remaining_amount
            ),
        })
      ),
  };
}


function simulateSequentialDeductions(
  grossAmount,
  otherDeductions,
  state
) {
  const gross =
    money(
      grossAmount
    );


  const other =
    money(
      otherDeductions
    );


  let available =
    Math.max(
      0,
      money(
        gross -
        other
      )
    );


  const loanItems =
    [];


  for (
    const loan of
    state.loans ||
    []
  ) {
    if (
      available <= 0
    ) {
      break;
    }


    const balance =
      money(
        loan.balance
      );


    const installment =
      money(
        loan.installment_amount
      );


    if (
      balance <= 0 ||
      installment <= 0
    ) {
      continue;
    }


    const amount =
      money(
        Math.min(
          balance,
          installment,
          available
        )
      );


    if (
      amount <= 0
    ) {
      continue;
    }


    loanItems.push({
      loan_id:
        Number(
          loan.id
        ),

      amount,

      balance_before:
        balance,

      balance_after:
        money(
          balance -
          amount
        ),
    });


    loan.balance =
      money(
        balance -
        amount
      );


    available =
      money(
        available -
        amount
      );
  }


  const loanTotal =
    money(
      loanItems.reduce(
        (
          sum,
          item
        ) =>
          sum +
          item.amount,
        0
      )
    );


  const chargeItems =
    [];


  for (
    const charge of
    state.charges ||
    []
  ) {
    if (
      available <= 0
    ) {
      break;
    }


    const before =
      money(
        charge.remaining_amount
      );


    if (
      before <= 0
    ) {
      continue;
    }


    const amount =
      money(
        Math.min(
          before,
          available
        )
      );


    if (
      amount <= 0
    ) {
      continue;
    }


    chargeItems.push({
      charge_id:
        Number(
          charge.id
        ),

      amount,

      remaining_before:
        before,

      remaining_after:
        money(
          before -
          amount
        ),
    });


    charge.remaining_amount =
      money(
        before -
        amount
      );


    available =
      money(
        available -
        amount
      );
  }


  const chargeTotal =
    money(
      chargeItems.reduce(
        (
          sum,
          item
        ) =>
          sum +
          item.amount,
        0
      )
    );


  const total =
    money(
      other +
      loanTotal +
      chargeTotal
    );


  return {
    otras:
      other,

    prestamo:
      loanTotal,

    consumos:
      chargeTotal,

    total,

    neto:
      money(
        Math.max(
          0,
          gross -
          total
        )
      ),

    plan_prestamo:
      loanItems,

    plan_consumos:
      chargeItems,
  };
}


function money(value) {
  return Number(
    Number(
      value || 0
    ).toFixed(2)
  );
}


function qty(value) {
  return Number(
    Number(
      value || 0
    ).toFixed(3)
  );
}


function tipDeliveryDate(
  dateISO
) {
  const date =
    parseISO(
      dateISO
    );

  /*
   * JS UTC:
   * 0 domingo
   * 6 sábado
   */
  if (
    date.getUTCDay() ===
    6
  ) {
    return iso(
      addDays(
        date,
        1
      )
    );
  }

  return iso(
    date
  );
}


function candidatePeriods(
  referenceISO,
  frequency,
  payDay = 0,
  lookbackDays = 45
) {
  const reference =
    parseISO(
      referenceISO
    );

  const freq =
    normalizeFrequency(
      frequency
    );

  const day =
    normalizePayDay(
      payDay
    );

  const start =
    addDays(
      reference,
      -Math.max(
        1,
        Number(
          lookbackDays ||
          45
        )
      )
    );

  const periods =
    [];


  if (
    freq ===
    "diario"
  ) {
    for (
      let d = new Date(
        start.getTime()
      );
      d <= reference;
      d = addDays(
        d,
        1
      )
    ) {
      const date =
        iso(
          d
        );

      periods.push({
        frecuencia:
          "diario",

        fecha_inicio:
          date,

        fecha_fin:
          date,

        fecha_pago:
          date,
      });
    }

    return periods;
  }


  if (
    freq ===
    "fin_semana"
  ) {
    for (
      let d = new Date(
        start.getTime()
      );
      d <= reference;
      d = addDays(
        d,
        1
      )
    ) {
      if (
        d.getUTCDay() !==
        0
      ) {
        continue;
      }

      const sunday =
        iso(
          d
        );

      const saturday =
        iso(
          addDays(
            d,
            -1
          )
        );

      periods.push({
        frecuencia:
          "fin_semana",

        fecha_inicio:
          saturday,

        fecha_fin:
          sunday,

        fecha_pago:
          sunday,
      });
    }

    return periods;
  }


  for (
    let d = new Date(
      start.getTime()
    );
    d <= reference;
    d = addDays(
      d,
      1
    )
  ) {
    if (
      d.getUTCDay() !==
      day
    ) {
      continue;
    }

    periods.push({
      frecuencia:
        "semanal",

      fecha_inicio:
        iso(
          addDays(
            d,
            -6
          )
        ),

      fecha_fin:
        iso(
          d
        ),

      fecha_pago:
        iso(
          d
        ),
    });
  }


  return periods;
}


async function getEmployee(
  conn,
  employeeId
) {
  const [[employee]] =
    await conn.query(
      `
        SELECT
          id,
          nombre,
          rol,
          puesto,
          activo,
          sueldo_base,
          frecuencia_pago,
          dia_pago

        FROM usuarios

        WHERE id = ?

        LIMIT 1
      `,
      [
        employeeId,
      ]
    );

  return employee ||
    null;
}


async function getAttendance(
  conn,
  employeeId,
  start,
  end
) {
  const [rows] =
    await conn.query(
      `
        SELECT
          id,

          DATE_FORMAT(
            fecha,
            '%Y-%m-%d'
          ) AS fecha,

          TIME_FORMAT(
            hora_entrada,
            '%H:%i:%s'
          ) AS hora_entrada,

          TIME_FORMAT(
            hora_salida,
            '%H:%i:%s'
          ) AS hora_salida,

          origen_entrada,
          origen_salida,
          estado_puntualidad,
          incidencia_tipo,
          incidencia_nota,
          ajuste_manual

        FROM asistencias

        WHERE
          usuario_id = ?
          AND fecha BETWEEN ? AND ?

        ORDER BY fecha ASC
      `,
      [
        employeeId,
        start,
        end,
      ]
    );

  return rows;
}


async function getWaiterSales(
  conn,
  name,
  date
) {
  const [[row]] =
    await conn.query(
      `
        SELECT
          COUNT(
            DISTINCT p.id
          ) AS mesas,

          COALESCE(
            SUM(
              CASE
                WHEN
                  LOWER(
                    COALESCE(
                      c.nombre,
                      ''
                    )
                  ) LIKE '%postre%'

                  OR LOWER(
                    COALESCE(
                      pi.nombre,
                      ''
                    )
                  ) LIKE '%postre%'

                  OR LOWER(
                    COALESCE(
                      pi.nombre,
                      ''
                    )
                  ) LIKE '%flan%'

                  OR LOWER(
                    COALESCE(
                      pi.nombre,
                      ''
                    )
                  ) LIKE '%pastel%'

                  OR LOWER(
                    COALESCE(
                      pi.nombre,
                      ''
                    )
                  ) LIKE '%pay%'

                THEN
                  pi.cantidad

                ELSE
                  0
              END
            ),
            0
          ) AS postres

        FROM pedidos p

        JOIN pedido_items pi
          ON pi.pedido_id =
             p.id

        LEFT JOIN productos pr
          ON pr.id =
             pi.producto_id

        LEFT JOIN categorias c
          ON c.id =
             pr.categoria_id

        WHERE
          (
            LOWER(
              COALESCE(
                p.mesero,
                ''
              )
            ) =
            LOWER(?)

            OR LOWER(
              COALESCE(
                p.mesero_secundario,
                ''
              )
            ) =
            LOWER(?)
          )

          AND DATE(
            COALESCE(
              p.created_at,
              NOW()
            )
          ) = ?

          AND p.estado IN (
            'pagado',
            'completado'
          )
      `,
      [
        name,
        name,
        date,
      ]
    );

  return {
    mesas:
      Number(
        row?.mesas ||
        0
      ),

    postres:
      Number(
        row?.postres ||
        0
      ),
  };
}


async function existingDailyDistribution(
  conn,
  poolId
) {
  const [rows] =
    await conn.query(
      `
        SELECT
          d.*,
          u.nombre,
          u.rol

        FROM daily_tip_distribution d

        JOIN usuarios u
          ON u.id =
             d.employee_id

        WHERE
          d.daily_tip_pool_id = ?

        ORDER BY
          u.nombre ASC
      `,
      [
        poolId,
      ]
    );

  return rows;
}


async function ensureDailyTipDistribution(
  conn,
  dateISO
) {
  const cutover =
    await getCutoverDate(
      conn
    );


  if (
    dateISO <
    cutover
  ) {
    return {
      pool:
        null,

      distributions:
        [],

      frozen:
        false,

      before_cutover:
        true,
    };
  }


  const [[pool]] =
    await conn.query(
      `
        SELECT
          id,
          DATE_FORMAT(
            pool_date,
            '%Y-%m-%d'
          ) AS pool_date,
          total_tips,
          waiters_percentage,
          kitchen_percentage,
          delivery_percentage

        FROM daily_tip_pool

        WHERE pool_date = ?

        LIMIT 1
      `,
      [
        dateISO,
      ]
    );


  if (
    !pool ||
    money(
      pool.total_tips
    ) <= 0
  ) {
    return {
      pool:
        pool ||
        null,

      distributions:
        [],

      frozen:
        false,
    };
  }


  const existing =
    await existingDailyDistribution(
      conn,
      pool.id
    );


  if (
    existing.length
  ) {
    return {
      pool,
      distributions:
        existing,
      frozen:
        true,
    };
  }


  const config =
    await getConfig();


  const [attendance] =
    await conn.query(
      `
        SELECT
          u.id,
          u.nombre,
          u.rol,

          TIME_FORMAT(
            a.hora_entrada,
            '%H:%i:%s'
          ) AS hora_entrada,

          TIME_FORMAT(
            a.hora_salida,
            '%H:%i:%s'
          ) AS hora_salida

        FROM asistencias a

        JOIN usuarios u
          ON u.id =
             a.usuario_id

        WHERE
          a.fecha = ?
          AND a.hora_entrada
              IS NOT NULL
          AND a.incidencia_tipo =
              'normal'

        ORDER BY
          u.id ASC
      `,
      [
        dateISO,
      ]
    );


  if (
    !attendance.length
  ) {
    return {
      pool,
      distributions:
        [],
      frozen:
        false,
    };
  }


  const participants =
    [];


  for (
    const row of
    attendance
  ) {
    const punctuality =
      calcularPuntualidad(
        row.hora_entrada,
        config
      );


    let hours =
      0;


    if (
      row.hora_entrada &&
      row.hora_salida
    ) {
      const [
        eh,
        em,
        es,
      ] =
        String(
          row.hora_entrada
        )
          .split(":")
          .map(Number);

      const [
        sh,
        sm,
        ss,
      ] =
        String(
          row.hora_salida
        )
          .split(":")
          .map(Number);

      const startSeconds =
        (
          eh * 3600
        ) +
        (
          em * 60
        ) +
        (
          es || 0
        );

      const endSeconds =
        (
          sh * 3600
        ) +
        (
          sm * 60
        ) +
        (
          ss || 0
        );

      hours =
        Math.max(
          0,
          (
            endSeconds -
            startSeconds
          ) /
          3600
        );
    }


    let sales = {
      mesas: 0,
      postres: 0,
    };


    if (
      row.rol ===
      "mesero"
    ) {
      sales =
        await getWaiterSales(
          conn,
          row.nombre,
          dateISO
        );
    }


    participants.push({
      ...row,

      hours_worked:
        qty(
          hours
        ),

      punctuality_factor:
        Number(
          punctuality.factor ||
          0
        ),

      punctuality_percent:
        Number(
          punctuality.porcentaje ||
          0
        ),

      mesas:
        sales.mesas,

      postres:
        sales.postres,
    });
  }


  const method =
    config.metodo_propinas ===
      "puntos"
      ? "puntos"
      : "ponderacion";


  const totalPool =
    money(
      pool.total_tips
    );


  const amounts =
    new Map();


  if (
    method ===
    "puntos"
  ) {
    const rolePoints =
      config
        .puntos_propinas
        ?.roles ||
      {};

    const individualPoints =
      config
        .puntos_propinas
        ?.empleados ||
      {};


    let totalPoints =
      0;


    for (
      const p of
      participants
    ) {
      const override =
        Object.prototype
          .hasOwnProperty.call(
            individualPoints,
            String(
              p.id
            )
          );

      const points =
        Math.max(
          0,
          Number(
            override
              ? individualPoints[
                  String(
                    p.id
                  )
                ]
              : rolePoints[
                  p.rol
                ] ||
                0
          )
        );


      p.tip_points =
        points;

      totalPoints +=
        points;
    }


    for (
      const p of
      participants
    ) {
      const amount =
        totalPoints > 0
          ? (
              totalPool *
              p.tip_points /
              totalPoints
            )
          : 0;

      amounts.set(
        p.id,
        money(
          amount
        )
      );
    }

  } else {

    const roleConfig = {
      mesero:
        Number(
          pool.waiters_percentage ??
          config
            .distribucion_propinas
            ?.meseros ??
          70
        ),

      cocina:
        Number(
          pool.kitchen_percentage ??
          config
            .distribucion_propinas
            ?.cocina ??
          20
        ),

      repartidor:
        Number(
          pool.delivery_percentage ??
          config
            .distribucion_propinas
            ?.repartidores ??
          10
        ),
    };


    for (
      const role of [
        "mesero",
        "cocina",
        "repartidor",
      ]
    ) {
      const group =
        participants.filter(
          (p) =>
            p.rol ===
            role
        );


      if (
        !group.length
      ) {
        continue;
      }


      const rolePool =
        totalPool *
        (
          Number(
            roleConfig[
              role
            ] ||
            0
          ) /
          100
        );


      if (
        role ===
        "mesero"
      ) {
        const weighting =
          config
            .ponderacion_meseros ||
          {};


        const basePct =
          Number(
            weighting.base ??
            50
          ) /
          100;

        const punctualityPct =
          Number(
            weighting.puntualidad ??
            30
          ) /
          100;

        const tablesPct =
          Number(
            weighting.mesas ??
            20
          ) /
          100;


        const totalPunctuality =
          group.reduce(
            (
              sum,
              p
            ) =>
              sum +
              Number(
                p.punctuality_factor ||
                0
              ),
            0
          );


        const totalTables =
          group.reduce(
            (
              sum,
              p
            ) =>
              sum +
              Number(
                p.mesas ||
                0
              ),
            0
          );


        for (
          const p of
          group
        ) {
          const base =
            (
              rolePool *
              basePct
            ) /
            group.length;


          const punctuality =
            totalPunctuality > 0
              ? (
                  rolePool *
                  punctualityPct *
                  (
                    p.punctuality_factor /
                    totalPunctuality
                  )
                )
              : (
                  rolePool *
                  punctualityPct /
                  group.length
                );


          const tables =
            totalTables > 0
              ? (
                  rolePool *
                  tablesPct *
                  (
                    p.mesas /
                    totalTables
                  )
                )
              : (
                  rolePool *
                  tablesPct /
                  group.length
                );


          amounts.set(
            p.id,
            money(
              base +
              punctuality +
              tables
            )
          );
        }

      } else {

        const totalPunctuality =
          group.reduce(
            (
              sum,
              p
            ) =>
              sum +
              Number(
                p.punctuality_factor ||
                0
              ),
            0
          );


        for (
          const p of
          group
        ) {
          const amount =
            totalPunctuality > 0
              ? (
                  rolePool *
                  (
                    p.punctuality_factor /
                    totalPunctuality
                  )
                )
              : (
                  rolePool /
                  group.length
                );


          amounts.set(
            p.id,
            money(
              amount
            )
          );
        }
      }
    }
  }


  const deliveryDate =
    tipDeliveryDate(
      dateISO
    );


  for (
    const p of
    participants
  ) {
    const amount =
      money(
        amounts.get(
          p.id
        ) ||
        0
      );


    if (
      amount <= 0
    ) {
      continue;
    }


    const snapshot = {
      version:
        "PAYROLL-R1",

      method,

      pool_date:
        dateISO,

      delivery_date:
        deliveryDate,

      total_pool:
        totalPool,

      role:
        p.rol,

      hours_worked:
        p.hours_worked,

      punctuality_factor:
        p.punctuality_factor,

      punctuality_percent:
        p.punctuality_percent,

      tables:
        p.mesas,

      tip_points:
        p.tip_points ||
        0,
    };


    await conn.query(
      `
        INSERT IGNORE INTO
          daily_tip_distribution (
            daily_tip_pool_id,
            employee_id,
            shift_date,
            hours_worked,
            penalty_factor,
            tip_amount_earned,
            delivery_date,
            delivery_status,
            calculation_json
          )

        VALUES (
          ?, ?, ?, ?, ?, ?,
          ?, 'pending', ?
        )
      `,
      [
        pool.id,
        p.id,
        dateISO,
        p.hours_worked,
        p.punctuality_factor,
        amount,
        deliveryDate,
        JSON.stringify(
          snapshot
        ),
      ]
    );
  }


  const distributions =
    await existingDailyDistribution(
      conn,
      pool.id
    );


  return {
    pool,
    distributions,
    frozen:
      true,
  };
}


async function ensureTipPoolsThrough(
  conn,
  referenceISO,
  lookbackDays = 45
) {
  const cutover =
    await getCutoverDate(
      conn
    );


  if (
    referenceISO <
    cutover
  ) {
    return;
  }


  const [pools] =
    await conn.query(
      `
        SELECT
          DATE_FORMAT(
            pool_date,
            '%Y-%m-%d'
          ) AS pool_date

        FROM daily_tip_pool

        WHERE
          pool_date BETWEEN
            DATE_SUB(
              ?,
              INTERVAL ? DAY
            )
            AND ?

        ORDER BY
          pool_date ASC
      `,
      [
        referenceISO,
        Number(
          lookbackDays ||
          45
        ),
        referenceISO,
      ]
    );


  for (
    const p of pools
  ) {
    if (
      p.pool_date <
      cutover
    ) {
      continue;
    }


    await ensureDailyTipDistribution(
      conn,
      p.pool_date
    );
  }
}


async function getPendingTips(
  conn,
  referenceISO,
  employeeId = null
) {
  const cutover =
    await getCutoverDate(
      conn
    );


  if (
    referenceISO <
    cutover
  ) {
    return [];
  }


  await ensureTipPoolsThrough(
    conn,
    referenceISO
  );


  let employeeFilter =
    "";

  const params = [
    referenceISO,
  ];


  if (
    employeeId
  ) {
    employeeFilter =
      "AND d.employee_id = ?";

    params.push(
      employeeId
    );
  }


  const [rows] =
    await conn.query(
      `
        SELECT
          d.id,
          d.employee_id,
          u.nombre,
          u.rol,

          DATE_FORMAT(
            d.shift_date,
            '%Y-%m-%d'
          ) AS shift_date,

          DATE_FORMAT(
            d.delivery_date,
            '%Y-%m-%d'
          ) AS delivery_date,

          d.hours_worked,
          d.penalty_factor,
          d.tip_amount_earned,
          d.delivery_status

        FROM daily_tip_distribution d

        JOIN usuarios u
          ON u.id =
             d.employee_id

        WHERE
          d.delivery_status =
            'pending'

          AND d.shift_date >=
            '${DEFAULT_CUTOVER_DATE}'

          AND d.delivery_date <= ?

          ${employeeFilter}

        ORDER BY
          d.delivery_date ASC,
          u.nombre ASC,
          d.shift_date ASC
      `,
      params
    );


  return rows.map(
    (r) => ({
      ...r,

      employee_id:
        Number(
          r.employee_id
        ),

      hours_worked:
        Number(
          r.hours_worked ||
          0
        ),

      tip_amount_earned:
        money(
          r.tip_amount_earned
        ),
    })
  );
}


async function calculateSettlement(
  conn,
  employeeId,
  start,
  end,
  options = {}
) {
  const employee =
    await getEmployee(
      conn,
      employeeId
    );


  if (
    !employee
  ) {
    throw Object.assign(
      new Error(
        "Empleado no encontrado."
      ),
      {
        status: 404,
      }
    );
  }


  const config =
    await getConfig();


  const attendance =
    await getAttendance(
      conn,
      employeeId,
      start,
      end
    );


  const worked =
    attendance.filter(
      (a) =>
        Boolean(
          a.hora_entrada
        )
    );


  let hours =
    0;

  let lateMinutes =
    0;

  let punctualitySum =
    0;

  let commissionDesserts =
    0;

  let dessertCount =
    0;

  let tables =
    0;


  for (
    const day of worked
  ) {
    const punctuality =
      calcularPuntualidad(
        day.hora_entrada,
        config
      );


    lateMinutes +=
      Number(
        punctuality.minutos_retardo ||
        0
      );

    punctualitySum +=
      Number(
        punctuality.porcentaje ||
        0
      );


    if (
      day.hora_entrada &&
      day.hora_salida
    ) {
      const [
        eh,
        em,
        es,
      ] =
        day.hora_entrada
          .split(":")
          .map(Number);

      const [
        sh,
        sm,
        ss,
      ] =
        day.hora_salida
          .split(":")
          .map(Number);

      hours +=
        Math.max(
          0,
          (
            (
              sh * 3600 +
              sm * 60 +
              (
                ss ||
                0
              )
            ) -
            (
              eh * 3600 +
              em * 60 +
              (
                es ||
                0
              )
            )
          ) /
          3600
        );
    }


    if (
      employee.rol ===
      "mesero"
    ) {
      const sales =
        await getWaiterSales(
          conn,
          employee.nombre,
          day.fecha
        );

      tables +=
        sales.mesas;

      dessertCount +=
        sales.postres;
    }
  }


  commissionDesserts =
    money(
      dessertCount *
      Number(
        config.comisiones
          ?.postre ||
        0
      )
    );


  const salary =
    money(
      Number(
        employee.sueldo_base ||
        0
      ) *
      worked.length
    );


  const bonuses =
    money(
      options.bonos ||
      0
    );


  const otherDeductions =
    money(
      options.deducciones ||
      0
    );


  /*
   * Las propinas NO forman parte del salario.
   * Se entregan con su propio calendario.
   */
  const gross =
    money(
      salary +
      commissionDesserts +
      bonuses
    );


  let loanPlan = {
    items: [],
    total: 0,
  };


  let chargePlan = {
    items: [],
    total: 0,
  };


  let loanDeduction =
    0;

  let chargeDeduction =
    0;


  if (
    !options.skipDeductions
  ) {
    const availableForLoan =
      Math.max(
        0,
        gross -
        otherDeductions
      );


    loanPlan =
      await loanService
        .planDeduction(
          conn,
          employeeId,
          availableForLoan,
          Boolean(
            options.lock
          )
        );


    loanDeduction =
      money(
        loanPlan.total ||
        0
      );


    const availableForCharges =
      Math.max(
        0,
        gross -
        otherDeductions -
        loanDeduction
      );


    chargePlan =
      await chargeService
        .planDeduction(
          conn,
          employeeId,
          availableForCharges,
          Boolean(
            options.lock
          )
        );


    chargeDeduction =
      money(
        chargePlan.total ||
        0
      );
  }


  const deductions =
    money(
      otherDeductions +
      loanDeduction +
      chargeDeduction
    );


  const net =
    money(
      Math.max(
        0,
        gross -
        deductions
      )
    );


  const pendingTips =
    options.skipTips
      ? []
      : await getPendingTips(
          conn,
          end,
          employeeId
        );


  const tipsDue =
    money(
      pendingTips.reduce(
        (
          sum,
          t
        ) =>
          sum +
          Number(
            t.tip_amount_earned ||
            0
          ),
        0
      )
    );


  const incidenceCount =
    attendance.filter(
      (a) =>
        a.incidencia_tipo &&
        a.incidencia_tipo !==
          "normal"
    ).length;


  const missingExitCount =
    worked.filter(
      (a) =>
        !a.hora_salida
    ).length;


  return {
    version:
      "PAYROLL-R1",

    empleado: {
      id:
        Number(
          employee.id
        ),

      nombre:
        employee.nombre,

      rol:
        employee.rol,

      puesto:
        employee.puesto,

      frecuencia_pago:
        normalizeFrequency(
          employee.frecuencia_pago
        ),

      dia_pago:
        normalizePayDay(
          employee.dia_pago
        ),

      sueldo_diario:
        money(
          employee.sueldo_base
        ),
    },

    periodo: {
      fecha_inicio:
        start,

      fecha_fin:
        end,
    },

    asistencia: {
      dias_trabajados:
        worked.length,

      horas_totales:
        qty(
          hours
        ),

      minutos_retardo:
        lateMinutes,

      porcentaje_puntualidad:
        worked.length
          ? Number(
              (
                punctualitySum /
                worked.length
              ).toFixed(2)
            )
          : 0,

      incidencias:
        incidenceCount,

      salidas_faltantes:
        missingExitCount,

      dias:
        attendance,
    },

    ingresos: {
      sueldo:
        salary,

      comision_postres:
        commissionDesserts,

      postres_vendidos:
        dessertCount,

      mesas_atendidas:
        tables,

      bonos:
        bonuses,

      bruto:
        gross,
    },

    deducciones: {
      otras:
        otherDeductions,

      prestamo:
        loanDeduction,

      consumos:
        chargeDeduction,

      total:
        deductions,

      plan_prestamo:
        loanPlan.items ||
        [],

      plan_consumos:
        chargePlan.items ||
        [],
    },

    propinas: {
      pendientes_entrega:
        tipsDue,

      distribuciones:
        pendingTips,
    },

    neto_nomina:
      net,

    total_movimiento_hoy:
      money(
        net +
        tipsDue
      ),

    requiere_revision:
      missingExitCount > 0,

    loanPlan,
    chargePlan,
  };
}


async function listPendingSettlements(
  conn,
  referenceISO,
  lookbackDays = 45
) {
  const cutover =
    await getCutoverDate(
      conn
    );


  const [employees] =
    await conn.query(
      `
        SELECT
          id,
          nombre,
          rol,
          sueldo_base,
          frecuencia_pago,
          dia_pago

        FROM usuarios

        WHERE activo = TRUE

        ORDER BY
          nombre ASC
      `
    );


  const payments =
    [];


  for (
    const employee of
    employees
  ) {
    const periods =
      candidatePeriods(
        referenceISO,
        employee.frecuencia_pago,
        employee.dia_pago,
        lookbackDays
      )
        .filter(
          (period) =>
            periodEligible(
              period,
              referenceISO,
              cutover
            )
        );


    const unpaid =
      [];


    for (
      const period of
      periods
    ) {
      const [[attendance]] =
        await conn.query(
          `
            SELECT
              COUNT(*) AS total

            FROM asistencias

            WHERE
              usuario_id = ?
              AND fecha BETWEEN ? AND ?
              AND hora_entrada
                  IS NOT NULL
          `,
          [
            employee.id,
            period.fecha_inicio,
            period.fecha_fin,
          ]
        );


      if (
        Number(
          attendance?.total ||
          0
        ) <= 0
      ) {
        continue;
      }


      const [[paid]] =
        await conn.query(
          `
            SELECT id
            FROM payroll_payments

            WHERE
              employee_id = ?
              AND fecha_inicio = ?
              AND fecha_fin = ?

            LIMIT 1
          `,
          [
            employee.id,
            period.fecha_inicio,
            period.fecha_fin,
          ]
        );


      if (
        paid
      ) {
        continue;
      }


      unpaid.push(
        period
      );
    }


    if (
      !unpaid.length
    ) {
      continue;
    }


    const deductionState =
      await loadDeductionState(
        conn,
        employee.id
      );


    for (
      const period of
      unpaid
    ) {
      const settlement =
        await calculateSettlement(
          conn,
          employee.id,
          period.fecha_inicio,
          period.fecha_fin,
          {
            skipDeductions:
              true,

            skipTips:
              true,
          }
        );


      const simulation =
        simulateSequentialDeductions(
          settlement
            .ingresos
            .bruto,

          settlement
            .deducciones
            .otras,

          deductionState
        );


      settlement.deducciones = {
        otras:
          simulation.otras,

        prestamo:
          simulation.prestamo,

        consumos:
          simulation.consumos,

        total:
          simulation.total,

        plan_prestamo:
          simulation
            .plan_prestamo,

        plan_consumos:
          simulation
            .plan_consumos,

        simuladas:
          true,
      };


      settlement.neto_nomina =
        simulation.neto;


      settlement.propinas = {
        independientes:
          true,

        pendientes_entrega:
          0,

        distribuciones:
          [],
      };


      settlement.total_movimiento_hoy =
        settlement.neto_nomina;


      payments.push({
        ...settlement,

        fecha_pago:
          period.fecha_pago,

        vencido:
          period.fecha_pago <
          referenceISO,

        vence_hoy:
          period.fecha_pago ===
          referenceISO,
      });
    }
  }


  payments.sort(
    (
      a,
      b
    ) => {
      const dateCompare =
        String(
          a.fecha_pago
        ).localeCompare(
          String(
            b.fecha_pago
          )
        );


      if (
        dateCompare !== 0
      ) {
        return dateCompare;
      }


      return String(
        a.empleado.nombre
      ).localeCompare(
        String(
          b.empleado.nombre
        )
      );
    }
  );


  const tips =
    await getPendingTips(
      conn,
      referenceISO
    );


  return {
    fecha:
      referenceISO,

    cutover,

    pagos:
      payments,

    propinas:
      tips,
  };
}


async function settlePayroll(
  conn,
  {
    employeeId,
    start,
    end,
    bonos = 0,
    deducciones = 0,
    actor = "",
  }
) {
  const [[existing]] =
    await conn.query(
      `
        SELECT id
        FROM payroll_payments
        WHERE
          employee_id = ?
          AND fecha_inicio = ?
          AND fecha_fin = ?
        LIMIT 1
        FOR UPDATE
      `,
      [
        employeeId,
        start,
        end,
      ]
    );


  if (
    existing
  ) {
    throw Object.assign(
      new Error(
        "Este periodo ya fue pagado."
      ),
      {
        status: 409,
      }
    );
  }


  const settlement =
    await calculateSettlement(
      conn,
      employeeId,
      start,
      end,
      {
        bonos,
        deducciones,
        lock:
          true,
      }
    );


  if (
    settlement
      .asistencia
      .dias_trabajados <=
    0
  ) {
    throw Object.assign(
      new Error(
        "El empleado no tiene días trabajados en el periodo."
      ),
      {
        status: 400,
      }
    );
  }


  const snapshot = {
    ...settlement,

    loanPlan:
      undefined,

    chargePlan:
      undefined,

    generated_at:
      new Date()
        .toISOString(),

    generated_by:
      actor ||
      null,
  };


  const [insert] =
    await conn.query(
      `
        INSERT INTO payroll_payments (
          employee_id,
          fecha_inicio,
          fecha_fin,
          sueldo_base,
          propinas,
          bonos,
          deducciones,
          loan_deduction,
          charge_deduction,
          total_pagado,
          snapshot_json,
          calculation_version,
          paid_by
        )

        VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, 'PAYROLL-R1', ?
        )
      `,
      [
        employeeId,
        start,
        end,

        settlement
          .ingresos
          .sueldo +
        settlement
          .ingresos
          .comision_postres,

        /*
         * Propinas independientes.
         * No se marcan como entregadas con la nómina.
         */
        0,

        settlement
          .ingresos
          .bonos,

        settlement
          .deducciones
          .total,

        settlement
          .deducciones
          .prestamo,

        settlement
          .deducciones
          .consumos,

        settlement
          .neto_nomina,

        JSON.stringify(
          snapshot
        ),

        actor ||
        null,
      ]
    );


  if (
    settlement
      .deducciones
      .prestamo >
    0
  ) {
    await loanService
      .commitDeductionPlan(
        conn,
        settlement.loanPlan,
        insert.insertId,
        actor
      );
  }


  if (
    settlement
      .deducciones
      .consumos >
    0
  ) {
    await chargeService
      .commitDeductionPlan(
        conn,
        settlement.chargePlan,
        insert.insertId,
        actor
      );
  }


  return {
    payment_id:
      Number(
        insert.insertId
      ),

    settlement:
      snapshot,
  };
}


async function deliverTips(
  conn,
  ids,
  actor = ""
) {
  const cleanIds = [
    ...new Set(
      (
        Array.isArray(
          ids
        )
          ? ids
          : []
      )
        .map(Number)
        .filter(
          (x) =>
            Number.isInteger(
              x
            ) &&
            x > 0
        )
    ),
  ];


  if (
    !cleanIds.length
  ) {
    throw Object.assign(
      new Error(
        "No hay propinas seleccionadas."
      ),
      {
        status: 400,
      }
    );
  }


  const placeholders =
    cleanIds
      .map(
        () =>
          "?"
      )
      .join(",");


  const [rows] =
    await conn.query(
      `
        SELECT
          id,
          employee_id,
          tip_amount_earned,
          delivery_status

        FROM daily_tip_distribution

        WHERE
          id IN (
            ${placeholders}
          )

        FOR UPDATE
      `,
      cleanIds
    );


  if (
    rows.length !==
    cleanIds.length
  ) {
    throw Object.assign(
      new Error(
        "Alguna distribución de propina no existe."
      ),
      {
        status: 404,
      }
    );
  }


  const already =
    rows.filter(
      (r) =>
        r.delivery_status !==
        "pending"
    );


  if (
    already.length
  ) {
    throw Object.assign(
      new Error(
        "Alguna propina ya fue entregada."
      ),
      {
        status: 409,
      }
    );
  }


  await conn.query(
    `
      UPDATE daily_tip_distribution

      SET
        delivery_status =
          'delivered',

        delivered_at =
          NOW(),

        delivered_by = ?

      WHERE
        id IN (
          ${placeholders}
        )
    `,
    [
      actor ||
      null,
      ...cleanIds,
    ]
  );


  return {
    count:
      cleanIds.length,

    total:
      money(
        rows.reduce(
          (
            sum,
            r
          ) =>
            sum +
            Number(
              r.tip_amount_earned ||
              0
            ),
          0
        )
      ),
  };
}


module.exports = {
  DEFAULT_CUTOVER_DATE,
  money,
  getCutoverDate,
  periodEligible,
  simulateSequentialDeductions,
  tipDeliveryDate,
  candidatePeriods,
  ensureDailyTipDistribution,
  ensureTipPoolsThrough,
  getPendingTips,
  calculateSettlement,
  listPendingSettlements,
  settlePayroll,
  deliverTips,
};
