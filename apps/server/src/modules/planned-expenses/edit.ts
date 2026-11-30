import { InvalidAmountError, parseAmount } from '@finanzas/shared';
import { NotFoundError, ValidationError, type Db } from '../../db/client';
import { runEdit } from '../plans/edit-core';
import { deletePlannedExpense, updatePlannedExpense, type PlannedExpense } from './service';

/**
 * Editar y borrar gastos puntuales con simulación. Un gasto puntual alimenta la fila automática "Otros gastos"
 * de los planes de su año, así que se muestra el efecto en el neto de esos planes.
 */

async function loadEditable(db: Db, userId: string, id: string) {
  const cur = (await db.query('SELECT * FROM planned_expenses WHERE id=$1 AND user_id=$2', [id, userId])).rows[0];
  if (!cur) throw new NotFoundError('gasto puntual');
  if (cur.done) {
    throw new ValidationError('EXPENSE_DONE', `"${cur.concept}" ya está realizado y tiene su movimiento en el flujo: edita ese movimiento en lugar del gasto puntual`);
  }
  const loan = await db.query('SELECT 1 FROM loan_installments WHERE planned_expense_id=$1', [id]);
  if (loan.rowCount) {
    throw new ValidationError('LOAN_INSTALLMENT', `"${cur.concept}" es la cuota de un préstamo: se gestiona desde el préstamo`);
  }
  return cur;
}

const yearOf = (d: string | Date) => Number((d instanceof Date ? d.toISOString() : String(d)).slice(0, 4));

async function plansOfYears(db: Db, userId: string, years: number[]): Promise<string[]> {
  const r = await db.query('SELECT id FROM plans WHERE user_id=$1 AND NOT archived AND year = ANY($2::int[]) ORDER BY year, name', [userId, [...new Set(years)]]);
  return r.rows.map((x: any) => x.id as string);
}

export async function updatePlannedExpenseTool(
  db: Db, userId: string, id: string,
  patch: { concept?: string; amount?: string | number; dueDate?: string; period?: string }, dryRun = false,
) {
  if (patch.concept === undefined && patch.amount === undefined && patch.dueDate === undefined && patch.period === undefined) {
    throw new ValidationError('NO_CHANGES', 'Indica qué cambiar: concept, amount, dueDate o period');
  }
  const cur = await loadEditable(db, userId, id);
  if (patch.amount !== undefined) {
    try {
      const n = parseAmount(patch.amount);
      if (!Number.isSafeInteger(n) || Math.abs(n) > 1e13) throw new InvalidAmountError(patch.amount);
    } catch (e) {
      if (e instanceof InvalidAmountError) throw new ValidationError('FORMULA_INVALIDA', `gasto "${cur.concept}": "${patch.amount}" no es un monto ni una fórmula válida`);
      throw e;
    }
  }
  const years = [yearOf(cur.due_date), ...(patch.dueDate ? [yearOf(patch.dueDate)] : [])];
  const out = await runEdit(db, userId, {
    planIds: await plansOfYears(db, userId, years),
    dryRun,
    apply: async (tx) => {
      const after = await updatePlannedExpense(tx, userId, id, {
        concept: patch.concept?.trim() || undefined, rawAmount: patch.amount, dueDate: patch.dueDate, periodLabel: patch.period,
      });
      return { expense: { before: toView(cur), after } };
    },
  });
  const { extra, plans, ...rest } = out;
  return { ...rest, ...extra, plans };
}

export async function deletePlannedExpenseTool(db: Db, userId: string, id: string, opts: { confirm?: boolean; dryRun?: boolean } = {}) {
  if (!opts.dryRun && opts.confirm !== true) {
    throw new ValidationError('CONFIRM_REQUIRED', 'Borrar un gasto puntual exige confirm: true (simula primero con dryRun y confirma con el usuario)');
  }
  const cur = await loadEditable(db, userId, id);
  const out = await runEdit(db, userId, {
    planIds: await plansOfYears(db, userId, [yearOf(cur.due_date)]),
    dryRun: opts.dryRun,
    apply: async (tx) => {
      await deletePlannedExpense(tx, userId, id);
      return { deleted: toView(cur) };
    },
  });
  const { extra, plans, ...rest } = out;
  return { ...rest, ...extra, plans };
}

function toView(r: any): PlannedExpense {
  return { id: r.id, concept: r.concept, amount: r.amount, periodLabel: r.period_label, dueDate: r.due_date, done: r.done, transactionId: r.transaction_id };
}
