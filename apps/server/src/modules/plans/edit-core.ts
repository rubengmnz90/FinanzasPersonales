import { InvalidAmountError } from '@finanzas/shared';
import { ValidationError, withTx, type Db, type Tx } from '../../db/client';
import { getPlanView, parseCellInput, type PlanView } from './service';

/**
 * Núcleo de las escrituras de planes hechas por el MCP.
 *
 * - Todo ocurre en UNA transacción: si algo falla no se guarda nada, y en el historial queda como una sola acción
 *   (se deshace completa con revertAction).
 * - Con `dryRun` se ejecuta la misma lógica y al final se hace ROLLBACK: la simulación no puede diferir de lo que se guarda.
 */

export interface CellChange {
  itemId: string;
  concept: string;
  kind: 'income' | 'expense';
  period: string;
  month: number;
  before: number;
  after: number;
  exprBefore: string | null;
  exprAfter: string | null;
  /** Solo filas automáticas ("Otros gastos"): true = valor manual que pisa al calculado. */
  overrideBefore?: boolean;
  overrideAfter?: boolean;
}

export interface NetChange {
  period: string;
  month: number;
  before: number;
  after: number;
  diff: number;
}

export interface PlanDiff {
  plan: { id: string; name: string; year: number };
  changes: CellChange[];
  /** Neto de cada cobro y mes afectado (aunque la diferencia sea 0). */
  net: NetChange[];
  grand: { before: number; after: number; diff: number };
}

export interface EditOutcome<T> {
  dryRun: boolean;
  saved: boolean;
  /** Identificador para revert_audit_action (solo si se guardó algo). */
  txId: number | null;
  notes: string[];
  plans: PlanDiff[];
  extra: T;
}

class DryRunSignal<T> extends Error {
  constructor(public outcome: EditOutcome<T>) {
    super('DRY_RUN');
  }
}

type CellInfo = { value: number; expr: string | null; override: boolean };

function flatten(view: PlanView | undefined): Map<string, CellInfo & { itemId: string; concept: string; kind: 'income' | 'expense'; period: string; month: number; auto: boolean }> {
  const out = new Map<string, any>();
  for (const p of view?.periods ?? []) {
    for (const it of p.items) {
      for (let m = 0; m < 12; m++) {
        out.set(`${it.id}:${m + 1}`, {
          itemId: it.id, concept: it.concept, kind: it.kind, period: p.label, month: m + 1, auto: !!it.auto,
          value: it.cells[m], expr: it.exprs[m], override: it.overrides[m],
        });
      }
    }
  }
  return out;
}

export function diffViews(before: PlanView | undefined, after: PlanView): PlanDiff {
  const b = flatten(before);
  const a = flatten(after);
  const changes: CellChange[] = [];
  for (const key of new Set([...b.keys(), ...a.keys()])) {
    const x = b.get(key);
    const y = a.get(key);
    const ref = (y ?? x)!;
    const bv = x?.value ?? 0;
    const av = y?.value ?? 0;
    const be = x?.expr ?? null;
    const ae = y?.expr ?? null;
    const bo = x?.override ?? false;
    const ao = y?.override ?? false;
    if (bv === av && be === ae && bo === ao) continue;
    changes.push({
      itemId: ref.itemId, concept: ref.concept, kind: ref.kind, period: ref.period, month: ref.month,
      before: bv, after: av, exprBefore: be, exprAfter: ae,
      ...(ref.auto ? { overrideBefore: bo, overrideAfter: ao } : {}),
    });
  }
  changes.sort((p, q) => p.period.localeCompare(q.period) || p.concept.localeCompare(q.concept) || p.month - q.month);

  const beforeNet = new Map<string, number>();
  for (const p of before?.periods ?? []) p.totals.net.forEach((v, m) => beforeNet.set(`${p.id}:${m + 1}`, v));
  const net: NetChange[] = [];
  const seen = new Set<string>();
  for (const p of after.periods) {
    for (const c of changes) {
      if (c.period !== p.label || seen.has(`${p.id}:${c.month}`)) continue;
      seen.add(`${p.id}:${c.month}`);
      const nb = beforeNet.get(`${p.id}:${c.month}`) ?? 0;
      const na = p.totals.net[c.month - 1];
      net.push({ period: p.label, month: c.month, before: nb, after: na, diff: na - nb });
    }
  }
  net.sort((p, q) => p.month - q.month || p.period.localeCompare(q.period));
  const gb = before?.grand.net ?? 0;
  return {
    plan: { id: after.plan.id, name: after.plan.name, year: after.plan.year },
    changes,
    net,
    grand: { before: gb, after: after.grand.net, diff: after.grand.net - gb },
  };
}

export interface EditSpec<T> {
  /** Planes cuyo resultado se compara antes y después. */
  planIds: string[];
  dryRun?: boolean;
  /** Se ejecuta dentro de la transacción; recibe el estado "antes" de cada plan. */
  apply: (tx: Tx, before: PlanView[]) => Promise<T>;
}

export async function runEdit<T>(db: Db, userId: string, spec: EditSpec<T>): Promise<EditOutcome<T>> {
  const dryRun = !!spec.dryRun;
  try {
    return await withTx(db, async (tx) => {
      const before: PlanView[] = [];
      for (const id of spec.planIds) before.push(await getPlanView(tx, userId, id)); // 404 si no es del usuario
      const extra = await spec.apply(tx, before);
      const plans: PlanDiff[] = [];
      for (let i = 0; i < spec.planIds.length; i++) plans.push(diffViews(before[i], await getPlanView(tx, userId, spec.planIds[i])));
      const notes = plans.flatMap(overrideNotes);
      // Los triggers del historial anotan cada fila realmente modificada con el id de esta transacción.
      const t = (await tx.query('SELECT txid_current() AS t, (SELECT COUNT(*) FROM audit_log WHERE tx_id = txid_current())::int AS n')).rows[0];
      const changed = t.n > 0;
      const txId = !dryRun && changed ? Number(t.t) : null;
      if (!changed) notes.push('Sin cambios: los valores pedidos ya eran los actuales.');
      const outcome: EditOutcome<T> = { dryRun, saved: !dryRun && changed, txId, notes, plans, extra };
      if (dryRun) throw new DryRunSignal(outcome);
      return outcome;
    });
  } catch (e) {
    if (e instanceof DryRunSignal) return e.outcome as EditOutcome<T>;
    throw e;
  }
}

function overrideNotes(p: PlanDiff): string[] {
  const out: string[] = [];
  const set = p.changes.filter((c) => c.overrideAfter && !c.overrideBefore);
  if (set.length) {
    out.push(
      `Fila automática "${set[0].concept}": ${set.length} celda(s) quedan con valor manual que pisa al calculado de los gastos puntuales (meses ${set.map((c) => c.month).join(', ')}). Para volver al calculado usa clear_plan_override.`,
    );
  }
  return out;
}

/** Aplana la respuesta de un plan único al formato de las herramientas. */
export function singlePlanResult<T extends object>(o: EditOutcome<T>) {
  const { plans, extra, ...rest } = o;
  return { ...rest, ...plans[0], ...extra };
}

// ───────────────────────────── validación de entradas ─────────────────────────────

export type Problem = { code: string; msg: string };

export function rejectIfProblems(problems: Problem[]): void {
  if (!problems.length) return;
  const codes = new Set(problems.map((p) => p.code));
  const shown = problems.slice(0, 20).map((p) => `- ${p.msg}`);
  if (problems.length > 20) shown.push(`- … y ${problems.length - 20} más`);
  throw new ValidationError(codes.size === 1 ? problems[0].code : 'CAMBIOS_RECHAZADOS', `No se guardó nada.\n${shown.join('\n')}`);
}

export const rowLabel = (it: { id: string; concept: string }) => `fila "${it.concept}" (${it.id})`;

/** Interpreta el valor de una celda con contexto (fila y mes) en el error. Solo enteros seguros en guaraníes. */
export function parseCellValue(
  it: { id: string; concept: string },
  month: number,
  raw: string | number,
): { amount: number; expr: string | null } | Problem {
  if (typeof raw === 'number' && !Number.isInteger(raw)) {
    return { code: 'MONTO_INVALIDO', msg: `${rowLabel(it)}, mes ${month}: ${raw} no es un entero (los montos son guaraníes enteros)` };
  }
  try {
    const r = parseCellInput(raw);
    if (!Number.isSafeInteger(r.amount) || Math.abs(r.amount) > 1e13) {
      return { code: 'MONTO_INVALIDO', msg: `${rowLabel(it)}, mes ${month}: "${raw}" da un monto fuera de rango (${r.amount})` };
    }
    return r;
  } catch (e) {
    if (e instanceof InvalidAmountError) {
      return { code: 'FORMULA_INVALIDA', msg: `${rowLabel(it)}, mes ${month}: "${raw}" no es un monto ni una fórmula válida` };
    }
    throw e;
  }
}

export const isProblem = (x: unknown): x is Problem => !!x && typeof x === 'object' && 'code' in x && 'msg' in x;
