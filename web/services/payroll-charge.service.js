"use strict";

/*
 * PAYROLL_CHARGES_ENGINE_N3B
 *
 * - catálogo o manual
 * - inventario transaccional
 * - descuento parcial si la nómina no alcanza
 * - nunca produce nómina negativa
 * - permanece pendiente hasta quedar totalmente cubierto
 */


function money(value) {
  const n =
    Number(value);

  if (!Number.isFinite(n)) {
    return 0;
  }

  return Number(
    n.toFixed(2)
  );
}


function qtyNumber(value) {
  const n =
    Number(value);

  if (!Number.isFinite(n)) {
    return 0;
  }

  return Number(
    n.toFixed(3)
  );
}


async function getPending(
  conn,
  employeeId,
  lock = false
) {
  const [rows] =
    await conn.query(
      `
        SELECT *
        FROM payroll_employee_charges
        WHERE employee_id = ?
          AND status = 'pending'
          AND remaining_amount > 0
        ORDER BY
          created_at ASC,
          id ASC
        ${lock ? "FOR UPDATE" : ""}
      `,
      [
        employeeId,
      ]
    );

  return rows;
}


async function totalPending(
  conn,
  employeeId = null
) {
  const params = [];

  let filter = "";

  if (employeeId) {
    filter =
      "AND employee_id = ?";

    params.push(
      employeeId
    );
  }

  const [[r]] =
    await conn.query(
      `
        SELECT
          COALESCE(
            SUM(remaining_amount),
            0
          ) AS total
        FROM payroll_employee_charges
        WHERE status = 'pending'
          AND remaining_amount > 0
          ${filter}
      `,
      params
    );

  return money(
    r?.total || 0
  );
}


async function planDeduction(
  conn,
  employeeId,
  availableAmount,
  lock = false
) {
  let available =
    Math.max(
      0,
      money(
        availableAmount
      )
    );

  const charges =
    await getPending(
      conn,
      employeeId,
      lock
    );

  const items = [];

  for (
    const charge of charges
  ) {
    if (available <= 0) {
      break;
    }

    const before =
      money(
        charge.remaining_amount
      );

    if (before <= 0) {
      continue;
    }

    const amount =
      money(
        Math.min(
          before,
          available
        )
      );

    if (amount <= 0) {
      continue;
    }

    items.push({
      charge_id:
        Number(charge.id),

      employee_id:
        Number(
          charge.employee_id
        ),

      amount,

      remaining_before:
        before,

      remaining_after:
        money(
          before - amount
        ),
    });

    available =
      money(
        available - amount
      );
  }

  return {
    items,

    total:
      money(
        items.reduce(
          (sum, x) =>
            sum + x.amount,
          0
        )
      ),
  };
}


async function commitDeductionPlan(
  conn,
  plan,
  payrollPaymentId,
  actor = ""
) {
  for (
    const item of
    plan.items || []
  ) {
    const completed =
      item.remaining_after <= 0;

    await conn.query(
      `
        UPDATE payroll_employee_charges
        SET
          remaining_amount = ?,
          status = ?,
          deducted_at =
            CASE
              WHEN ? = 1
                THEN NOW()
              ELSE deducted_at
            END
        WHERE id = ?
      `,
      [
        item.remaining_after,
        completed
          ? "deducted"
          : "pending",
        completed
          ? 1
          : 0,
        item.charge_id,
      ]
    );

    await conn.query(
      `
        INSERT INTO
          payroll_employee_charge_movements (
            charge_id,
            employee_id,
            payroll_payment_id,
            movement_type,
            amount,
            remaining_before,
            remaining_after,
            note,
            created_by
          )
        VALUES (
          ?, ?, ?,
          'payroll_deduction',
          ?, ?, ?, ?, ?
        )
      `,
      [
        item.charge_id,
        item.employee_id,
        payrollPaymentId,
        item.amount,
        item.remaining_before,
        item.remaining_after,
        "Descuento automático de nómina",
        actor || null,
      ]
    );
  }

  return plan;
}


async function applyInventory(
  conn,
  product,
  quantity,
  actor
) {
  const qty =
    qtyNumber(quantity);

  const [recipes] =
    await conn.query(
      `
        SELECT
          r.insumo_id,
          r.cantidad,
          i.nombre,
          i.stock_actual
        FROM recetas r
        JOIN insumos i
          ON i.id = r.insumo_id
        WHERE r.producto_id = ?
        ORDER BY r.insumo_id
        FOR UPDATE
      `,
      [
        product.id,
      ]
    );


  /*
   * Igual que el flujo de pedidos:
   * receta primero; si no hay receta,
   * usa stock directo del producto.
   */
  if (recipes.length) {
    const snapshot = [];

    for (
      const recipe of recipes
    ) {
      const required =
        qtyNumber(
          Number(
            recipe.cantidad || 0
          ) * qty
        );

      const before =
        qtyNumber(
          recipe.stock_actual
        );

      const after =
        qtyNumber(
          before - required
        );

      if (after < 0) {
        throw Object.assign(
          new Error(
            `Stock insuficiente de ${recipe.nombre}. Disponible: ${before}`
          ),
          {
            status: 409,
          }
        );
      }

      snapshot.push({
        type: "insumo",
        id:
          Number(
            recipe.insumo_id
          ),
        quantity:
          required,
        before,
        after,
        name:
          recipe.nombre,
      });
    }


    for (
      const item of snapshot
    ) {
      await conn.query(
        `
          UPDATE insumos
          SET stock_actual = ?
          WHERE id = ?
        `,
        [
          item.after,
          item.id,
        ]
      );
    }

    return snapshot;
  }


  if (
    Number(
      product.seguimiento_stock
    ) === 1
  ) {
    const before =
      qtyNumber(
        product.stock_actual
      );

    const after =
      qtyNumber(
        before - qty
      );

    if (after < 0) {
      throw Object.assign(
        new Error(
          `Stock insuficiente. Disponible: ${before}`
        ),
        {
          status: 409,
        }
      );
    }

    await conn.query(
      `
        UPDATE productos
        SET stock_actual = ?
        WHERE id = ?
      `,
      [
        after,
        product.id,
      ]
    );

    await conn.query(
      `
        INSERT INTO
          producto_inventario_movimientos (
            producto_id,
            tipo,
            cantidad,
            stock_anterior,
            stock_nuevo,
            motivo,
            usuario,
            referencia,
            notas
          )
        VALUES (
          ?,
          'salida',
          ?, ?, ?,
          'Consumo de empleado',
          ?,
          NULL,
          'N3B consumo de empleado'
        )
      `,
      [
        product.id,
        qty,
        before,
        after,
        actor || "Sistema",
      ]
    );

    return [
      {
        type:
          "producto",

        id:
          Number(
            product.id
          ),

        quantity:
          qty,

        before,

        after,

        name:
          product.nombre,
      },
    ];
  }


  return [];
}


async function restoreInventory(
  conn,
  snapshot,
  actor,
  reference
) {
  for (
    const item of
    snapshot || []
  ) {
    if (
      item.type ===
      "producto"
    ) {
      const [[p]] =
        await conn.query(
          `
            SELECT
              id,
              stock_actual
            FROM productos
            WHERE id = ?
            FOR UPDATE
          `,
          [
            item.id,
          ]
        );

      if (!p) {
        continue;
      }

      const before =
        qtyNumber(
          p.stock_actual
        );

      const after =
        qtyNumber(
          before +
          Number(
            item.quantity || 0
          )
        );

      await conn.query(
        `
          UPDATE productos
          SET stock_actual = ?
          WHERE id = ?
        `,
        [
          after,
          item.id,
        ]
      );

      await conn.query(
        `
          INSERT INTO
            producto_inventario_movimientos (
              producto_id,
              tipo,
              cantidad,
              stock_anterior,
              stock_nuevo,
              motivo,
              usuario,
              referencia,
              notas
            )
          VALUES (
            ?,
            'devolucion',
            ?, ?, ?,
            'Cancelación consumo empleado',
            ?,
            ?,
            'Restauración automática N3B'
          )
        `,
        [
          item.id,
          item.quantity,
          before,
          after,
          actor || "Sistema",
          reference || null,
        ]
      );
    }


    if (
      item.type ===
      "insumo"
    ) {
      await conn.query(
        `
          UPDATE insumos
          SET
            stock_actual =
              stock_actual + ?
          WHERE id = ?
        `,
        [
          item.quantity,
          item.id,
        ]
      );
    }
  }
}


async function createCharge(
  conn,
  {
    employeeId,
    source,
    productId,
    quantity,
    priceMode,
    unitPrice,
    concept,
    notes,
    actor,
  }
) {
  const [[employee]] =
    await conn.query(
      `
        SELECT
          id,
          nombre
        FROM usuarios
        WHERE id = ?
          AND activo = TRUE
        LIMIT 1
      `,
      [
        employeeId,
      ]
    );

  if (!employee) {
    throw Object.assign(
      new Error(
        "Empleado no encontrado."
      ),
      {
        status: 404,
      }
    );
  }


  if (source === "manual") {
    const amount =
      money(
        unitPrice
      );

    if (amount <= 0) {
      throw Object.assign(
        new Error(
          "El monto debe ser mayor a cero."
        ),
        {
          status: 400,
        }
      );
    }

    const cleanConcept =
      String(
        concept || ""
      ).trim();

    if (!cleanConcept) {
      throw Object.assign(
        new Error(
          "El concepto es obligatorio."
        ),
        {
          status: 400,
        }
      );
    }

    const [insert] =
      await conn.query(
        `
          INSERT INTO
            payroll_employee_charges (
              employee_id,
              product_id,
              source,
              concept,
              quantity,
              unit_price,
              total_amount,
              remaining_amount,
              price_mode,
              inventory_applied,
              inventory_snapshot,
              notes,
              created_by
            )
          VALUES (
            ?, NULL,
            'manual',
            ?,
            1,
            ?,
            ?,
            ?,
            'manual',
            0,
            NULL,
            ?,
            ?
          )
        `,
        [
          employeeId,
          cleanConcept,
          amount,
          amount,
          amount,
          String(
            notes || ""
          ).trim() || null,
          actor || null,
        ]
      );

    return {
      id:
        Number(
          insert.insertId
        ),

      employee_name:
        employee.nombre,

      concept:
        cleanConcept,

      quantity: 1,

      unit_price:
        amount,

      total_amount:
        amount,

      remaining_amount:
        amount,

      source:
        "manual",

      price_mode:
        "manual",
    };
  }


  if (source !== "catalog") {
    throw Object.assign(
      new Error(
        "Tipo de consumo inválido."
      ),
      {
        status: 400,
      }
    );
  }


  const qty =
    qtyNumber(
      quantity
    );

  if (qty <= 0) {
    throw Object.assign(
      new Error(
        "Cantidad inválida."
      ),
      {
        status: 400,
      }
    );
  }


  const [[product]] =
    await conn.query(
      `
        SELECT
          id,
          nombre,
          precio,
          costo,
          seguimiento_stock,
          stock_actual,
          es_compuesto,
          inventario_unidad
        FROM productos
        WHERE id = ?
          AND activo = TRUE
        LIMIT 1
        FOR UPDATE
      `,
      [
        productId,
      ]
    );

  if (!product) {
    throw Object.assign(
      new Error(
        "Producto no encontrado."
      ),
      {
        status: 404,
      }
    );
  }


  const mode =
    [
      "regular",
      "cost",
      "employee",
      "manual",
    ].includes(priceMode)
      ? priceMode
      : "regular";


  let price = 0;

  if (mode === "regular") {
    price =
      money(
        product.precio
      );
  } else if (
    mode === "cost"
  ) {
    price =
      money(
        product.costo
      );
  } else {
    price =
      money(
        unitPrice
      );
  }


  if (price < 0) {
    throw Object.assign(
      new Error(
        "Precio inválido."
      ),
      {
        status: 400,
      }
    );
  }


  const total =
    money(
      qty * price
    );


  if (total <= 0) {
    throw Object.assign(
      new Error(
        "El total del consumo debe ser mayor a cero."
      ),
      {
        status: 400,
      }
    );
  }


  const snapshot =
    await applyInventory(
      conn,
      product,
      qty,
      actor
    );


  const [insert] =
    await conn.query(
      `
        INSERT INTO
          payroll_employee_charges (
            employee_id,
            product_id,
            source,
            concept,
            quantity,
            unit_price,
            total_amount,
            remaining_amount,
            price_mode,
            inventory_applied,
            inventory_snapshot,
            notes,
            created_by
          )
        VALUES (
          ?, ?,
          'catalog',
          ?,
          ?, ?, ?, ?,
          ?,
          ?,
          ?,
          ?,
          ?
        )
      `,
      [
        employeeId,
        product.id,
        product.nombre,
        qty,
        price,
        total,
        total,
        mode,
        snapshot.length
          ? 1
          : 0,
        snapshot.length
          ? JSON.stringify(
              snapshot
            )
          : null,
        String(
          notes || ""
        ).trim() || null,
        actor || null,
      ]
    );


  return {
    id:
      Number(
        insert.insertId
      ),

    employee_name:
      employee.nombre,

    product_id:
      product.id,

    concept:
      product.nombre,

    quantity:
      qty,

    unit_price:
      price,

    total_amount:
      total,

    remaining_amount:
      total,

    source:
      "catalog",

    price_mode:
      mode,

    inventory_applied:
      snapshot.length
        ? 1
        : 0,
  };
}


async function cancelCharge(
  conn,
  chargeId,
  actor,
  note = ""
) {
  const [[charge]] =
    await conn.query(
      `
        SELECT *
        FROM payroll_employee_charges
        WHERE id = ?
        LIMIT 1
        FOR UPDATE
      `,
      [
        chargeId,
      ]
    );

  if (!charge) {
    throw Object.assign(
      new Error(
        "Consumo no encontrado."
      ),
      {
        status: 404,
      }
    );
  }


  if (
    charge.status !==
    "pending"
  ) {
    throw Object.assign(
      new Error(
        "Sólo se pueden cancelar consumos pendientes."
      ),
      {
        status: 409,
      }
    );
  }


  const original =
    money(
      charge.total_amount
    );

  const remaining =
    money(
      charge.remaining_amount
    );


  /*
   * Si ya tuvo descuento parcial de nómina,
   * no permitimos cancelar para no alterar historia.
   */
  if (
    remaining !== original
  ) {
    throw Object.assign(
      new Error(
        "Este consumo ya tuvo un descuento parcial de nómina y no puede cancelarse."
      ),
      {
        status: 409,
      }
    );
  }


  let snapshot = [];

  if (
    charge.inventory_snapshot
  ) {
    try {
      snapshot =
        JSON.parse(
          charge.inventory_snapshot
        );
    } catch (_) {
      snapshot = [];
    }
  }


  if (
    Number(
      charge.inventory_applied
    ) === 1
  ) {
    await restoreInventory(
      conn,
      snapshot,
      actor,
      `CONS-${charge.id}`
    );
  }


  await conn.query(
    `
      UPDATE payroll_employee_charges
      SET
        status = 'cancelled',
        remaining_amount = 0,
        cancelled_at = NOW()
      WHERE id = ?
    `,
    [
      charge.id,
    ]
  );


  await conn.query(
    `
      INSERT INTO
        payroll_employee_charge_movements (
          charge_id,
          employee_id,
          movement_type,
          amount,
          remaining_before,
          remaining_after,
          note,
          created_by
        )
      VALUES (
        ?, ?,
        'cancellation',
        ?,
        ?,
        0,
        ?,
        ?
      )
    `,
    [
      charge.id,
      charge.employee_id,
      original,
      remaining,
      String(
        note ||
        "Cancelación administrativa"
      ).trim(),
      actor || null,
    ]
  );


  return charge;
}


module.exports = {
  money,
  qtyNumber,
  getPending,
  totalPending,
  planDeduction,
  commitDeductionPlan,
  createCharge,
  cancelCharge,
};
