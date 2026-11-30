"use strict";

/*
 * PAYROLL_LOANS_ENGINE_N2
 *
 * Los importes de movimientos son positivos.
 * balance_before / balance_after llevan la cuenta.
 *
 * Ningún descuento automático ocurre por fecha.
 * Sólo se ejecuta dentro de una liquidación real de nómina.
 */

function moneyNumber(value) {
  const n = Number(value);

  if (!Number.isFinite(n)) {
    return 0;
  }

  return Number(n.toFixed(2));
}


function folio(id) {
  return (
    "PRE-" +
    String(Number(id) || 0)
      .padStart(6, "0")
  );
}


async function getEmployeeLoans(
  conn,
  employeeId,
  {
    includeClosed = true,
    lock = false,
  } = {}
) {
  const whereClosed =
    includeClosed
      ? ""
      : `
        AND l.status IN (
          'active',
          'paused'
        )
        AND l.balance > 0
      `;

  const lockSql =
    lock
      ? " FOR UPDATE"
      : "";

  const [rows] =
    await conn.query(
      `
        SELECT
          l.*,
          u.nombre AS employee_name,
          u.rol,
          COALESCE(
            u.frecuencia_pago,
            'semanal'
          ) AS payment_frequency
        FROM payroll_loans l
        JOIN usuarios u
          ON u.id = l.employee_id
        WHERE l.employee_id = ?
        ${whereClosed}
        ORDER BY
          CASE
            WHEN l.status = 'active' THEN 0
            WHEN l.status = 'paused' THEN 1
            ELSE 2
          END,
          l.id DESC
        ${lockSql}
      `,
      [employeeId]
    );

  return rows;
}


async function getLoan(
  conn,
  loanId,
  lock = false
) {
  const [[loan]] =
    await conn.query(
      `
        SELECT
          l.*,
          u.nombre AS employee_name,
          u.rol,
          COALESCE(
            u.frecuencia_pago,
            'semanal'
          ) AS payment_frequency
        FROM payroll_loans l
        JOIN usuarios u
          ON u.id = l.employee_id
        WHERE l.id = ?
        LIMIT 1
        ${lock ? "FOR UPDATE" : ""}
      `,
      [loanId]
    );

  return loan || null;
}


async function totalBalance(
  conn,
  employeeId
) {
  const [[r]] =
    await conn.query(
      `
        SELECT
          COALESCE(
            SUM(balance),
            0
          ) AS total
        FROM payroll_loans
        WHERE employee_id = ?
          AND status IN (
            'active',
            'paused'
          )
          AND balance > 0
      `,
      [employeeId]
    );

  return moneyNumber(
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
      moneyNumber(
        availableAmount
      )
    );

  const loans =
    await getEmployeeLoans(
      conn,
      employeeId,
      {
        includeClosed: false,
        lock,
      }
    );

  const plan = [];

  for (const loan of loans) {
    if (
      loan.status !== "active" ||
      available <= 0
    ) {
      continue;
    }

    const balance =
      moneyNumber(
        loan.balance
      );

    const installment =
      moneyNumber(
        loan.installment_amount
      );

    if (
      balance <= 0 ||
      installment <= 0
    ) {
      continue;
    }

    const amount =
      moneyNumber(
        Math.min(
          balance,
          installment,
          available
        )
      );

    if (amount <= 0) {
      continue;
    }

    plan.push({
      loan_id:
        Number(loan.id),

      employee_id:
        Number(loan.employee_id),

      amount,

      balance_before:
        balance,

      balance_after:
        moneyNumber(
          balance - amount
        ),
    });

    available =
      moneyNumber(
        available - amount
      );
  }

  return {
    items: plan,

    total:
      moneyNumber(
        plan.reduce(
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
    const status =
      item.balance_after <= 0
        ? "settled"
        : "active";

    await conn.query(
      `
        UPDATE payroll_loans
        SET
          balance = ?,
          status = ?,
          settled_at =
            CASE
              WHEN ? = 'settled'
                THEN NOW()
              ELSE settled_at
            END
        WHERE id = ?
      `,
      [
        item.balance_after,
        status,
        status,
        item.loan_id,
      ]
    );

    await conn.query(
      `
        INSERT INTO
          payroll_loan_movements (
            loan_id,
            employee_id,
            payroll_payment_id,
            movement_type,
            amount,
            balance_before,
            balance_after,
            note,
            created_by
          )
        VALUES (
          ?, ?, ?,
          'payroll_deduction',
          ?, ?, ?,
          ?,
          ?
        )
      `,
      [
        item.loan_id,
        item.employee_id,
        payrollPaymentId,
        item.amount,
        item.balance_before,
        item.balance_after,
        "Descuento automático de nómina",
        actor || null,
      ]
    );
  }

  return plan;
}


async function createLoan(
  conn,
  {
    employeeId,
    amount,
    installment,
    concept,
    actor,
  }
) {
  const principal =
    moneyNumber(amount);

  const installmentAmount =
    moneyNumber(installment);

  if (principal <= 0) {
    throw Object.assign(
      new Error(
        "El monto del préstamo debe ser mayor a cero."
      ),
      { status: 400 }
    );
  }

  if (installmentAmount <= 0) {
    throw Object.assign(
      new Error(
        "La cuota debe ser mayor a cero."
      ),
      { status: 400 }
    );
  }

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
      [employeeId]
    );

  if (!employee) {
    throw Object.assign(
      new Error(
        "Empleado no encontrado."
      ),
      { status: 404 }
    );
  }

  const [insert] =
    await conn.query(
      `
        INSERT INTO payroll_loans (
          employee_id,
          amount_original,
          balance,
          installment_amount,
          concept,
          status,
          created_by
        )
        VALUES (
          ?, ?, ?, ?, ?,
          'active',
          ?
        )
      `,
      [
        employeeId,
        principal,
        principal,
        installmentAmount,
        String(
          concept || ""
        ).trim() || null,
        actor || null,
      ]
    );

  const loanId =
    Number(
      insert.insertId
    );

  await conn.query(
    `
      INSERT INTO
        payroll_loan_movements (
          loan_id,
          employee_id,
          movement_type,
          amount,
          balance_before,
          balance_after,
          note,
          created_by
        )
      VALUES (
        ?, ?,
        'disbursement',
        ?,
        0,
        ?,
        ?,
        ?
      )
    `,
    [
      loanId,
      employeeId,
      principal,
      principal,
      "Otorgamiento de préstamo",
      actor || null,
    ]
  );

  return getLoan(
    conn,
    loanId
  );
}


async function manualPayment(
  conn,
  loanId,
  amount,
  actor,
  note = ""
) {
  const loan =
    await getLoan(
      conn,
      loanId,
      true
    );

  if (!loan) {
    throw Object.assign(
      new Error(
        "Préstamo no encontrado."
      ),
      { status: 404 }
    );
  }

  if (
    ![
      "active",
      "paused",
    ].includes(loan.status)
  ) {
    throw Object.assign(
      new Error(
        "El préstamo ya está cerrado."
      ),
      { status: 409 }
    );
  }

  const payment =
    moneyNumber(amount);

  const before =
    moneyNumber(
      loan.balance
    );

  if (
    payment <= 0 ||
    payment > before
  ) {
    throw Object.assign(
      new Error(
        "El abono es inválido o supera el saldo."
      ),
      { status: 400 }
    );
  }

  const after =
    moneyNumber(
      before - payment
    );

  const status =
    after <= 0
      ? "settled"
      : loan.status;

  await conn.query(
    `
      UPDATE payroll_loans
      SET
        balance = ?,
        status = ?,
        settled_at =
          CASE
            WHEN ? = 'settled'
              THEN NOW()
            ELSE settled_at
          END
      WHERE id = ?
    `,
    [
      after,
      status,
      status,
      loan.id,
    ]
  );

  const [insert] =
    await conn.query(
      `
        INSERT INTO
          payroll_loan_movements (
            loan_id,
            employee_id,
            movement_type,
            amount,
            balance_before,
            balance_after,
            note,
            created_by
          )
        VALUES (
          ?, ?,
          'manual_payment',
          ?, ?, ?, ?, ?
        )
      `,
      [
        loan.id,
        loan.employee_id,
        payment,
        before,
        after,
        String(
          note || ""
        ).trim() ||
          "Abono manual",
        actor || null,
      ]
    );

  return {
    loan:
      await getLoan(
        conn,
        loan.id
      ),

    movement_id:
      Number(
        insert.insertId
      ),

    amount:
      payment,

    balance_before:
      before,

    balance_after:
      after,
  };
}


module.exports = {
  moneyNumber,
  folio,
  getEmployeeLoans,
  getLoan,
  totalBalance,
  planDeduction,
  commitDeductionPlan,
  createLoan,
  manualPayment,
};
