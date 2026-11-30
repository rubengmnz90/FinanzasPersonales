import { ValidationError, withTx, type Db, type Tx } from '../../db/client';
import { clonePlanIn, createPlanIn, getPlanView, type Plan } from './service';

/** Crear y clonar planes con simulación (dryRun) y una sola acción en el historial. */

class DryRunSignal<T> extends Error {
  constructor(public value: T) {
    super('DRY_RUN');
  }
}

async function inTx<T>(db: Db, dryRun: boolean, fn: (tx: Tx) => Promise<T>): Promise<T> {
  try {
    return await withTx(db, async (tx) => {
      const r = await fn(tx);
      if (dryRun) throw new DryRunSignal(r);
      return r;
    });
  } catch (e) {
    if (e instanceof DryRunSignal) return e.value as T;
    throw e;
  }
}

async function assertNameFree(tx: Tx, userId: string, year: number, name: string) {
  const r = await tx.query('SELECT 1 FROM plans WHERE user_id=$1 AND year=$2 AND name=$3 AND NOT archived', [userId, year, name]);
  if (r.rowCount) throw new ValidationError('PLAN_EXISTS', `Ya existe un plan "${name}" para ${year}`);
}

export async function createPlanTool(
  db: Db, userId: string,
  input: { year: number; name: string; periods: { label: string; dayOfMonth: number }[] }, dryRun = false,
) {
  const name = input.name.trim();
  if (!name) throw new ValidationError('NAME_REQUIRED', 'El plan necesita un nombre');
  const labels = input.periods.map((p) => p.label.trim().toLowerCase());
  if (new Set(labels).size !== labels.length || labels.some((l) => !l)) {
    throw new ValidationError('BAD_PERIODS', 'Los cobros necesitan nombres distintos y no vacíos');
  }
  const r = await inTx(db, dryRun, async (tx) => {
    await assertNameFree(tx, userId, input.year, name);
    const plan = await createPlanIn(tx, userId, { year: input.year, name, periods: input.periods.map((p) => ({ ...p, label: p.label.trim() })) });
    const view = await getPlanView(tx, userId, plan.id);
    const txId = dryRun ? null : Number((await tx.query('SELECT txid_current() AS t')).rows[0].t);
    return { plan, periods: view.periods.map((p) => ({ id: p.id, label: p.label, dayOfMonth: p.dayOfMonth })), txId };
  });
  return {
    dryRun, saved: !dryRun, txId: r.txId,
    plan: dryRun ? { ...r.plan, id: null } : r.plan,
    periods: dryRun ? r.periods.map((p) => ({ ...p, id: null })) : r.periods,
    notes: ['Plan vacío: agrega filas con add_plan_row.'],
  };
}

export async function clonePlanTool(
  db: Db, userId: string, planId: string, input: { name: string; year?: number }, dryRun = false,
) {
  const name = input.name.trim();
  if (!name) throw new ValidationError('NAME_REQUIRED', 'El plan necesita un nombre');
  const r = await inTx(db, dryRun, async (tx) => {
    const src = await getPlanView(tx, userId, planId); // 404 si no es del usuario
    const year = input.year ?? src.plan.year;
    await assertNameFree(tx, userId, year, name);
    const plan = await clonePlanIn(tx, userId, planId, { name, year });
    const view = await getPlanView(tx, userId, plan.id);
    const items = view.periods.flatMap((p) => p.items);
    const manual = items.filter((i) => i.auto).reduce((n, i) => n + i.overrides.filter(Boolean).length, 0);
    const txId = dryRun ? null : Number((await tx.query('SELECT txid_current() AS t')).rows[0].t);
    return { plan, view, rows: items.length, manual, txId, srcYear: src.plan.year };
  });
  const notes = ['El clon copia filas, montos y fórmulas; no copia los gastos puntuales (son por fecha).'];
  if (r.manual > 0) {
    notes.push(
      `Se copiaron ${r.manual} celda(s) de "Otros gastos" con valor manual (pisan al calculado): si no las quieres, usa clear_plan_override en el plan nuevo.`,
    );
  }
  return {
    dryRun, saved: !dryRun, txId: r.txId,
    plan: dryRun ? { ...r.plan, id: null } : r.plan,
    sourcePlanId: planId,
    rows: r.rows,
    grand: r.view.grand,
    notes,
  };
}

export type { Plan };
