import { NotFoundError, ValidationError, type Db, type Tx } from '../../db/client';
import {
  isProblem, parseCellValue, rejectIfProblems, rowLabel, runEdit, singlePlanResult, type Problem,
} from './edit-core';
import { addItem, applyAdjust, clearOverride, removeItem, renameItem, setCell, type PlanItemView, type PlanView } from './service';

/**
 * Escrituras de planes pensadas para el MCP: varias celdas/filas en una sola operación atómica, con simulación
 * (dryRun), control de concurrencia (expected) y una sola acción en el historial. Reutilizan los servicios que usa la web.
 */

type Found = { item: PlanItemView; periodId: string; periodLabel: string };

function findItem(view: PlanView, itemId: string): Found | null {
  for (const p of view.periods) {
    const item = p.items.find((i) => i.id === itemId);
    if (item) return { item, periodId: p.id, periodLabel: p.label };
  }
  return null;
}

const checkMonth = (m: number) => {
  if (!Number.isInteger(m) || m < 1 || m > 12) throw new ValidationError('BAD_MONTH', `Mes inválido: ${m} (de 1 a 12)`);
};

// ───────────────────────────── set_plan_cells ─────────────────────────────

export interface CellInput {
  itemId: string;
  month: number;
  value: string | number;
  /** Valor actual esperado; si no coincide se rechaza todo. */
  expected?: number;
}

export async function setPlanCells(db: Db, userId: string, planId: string, changes: CellInput[], dryRun = false) {
  if (!changes.length) throw new ValidationError('NO_CHANGES', 'Indica al menos un cambio');
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun,
    apply: async (tx, [view]) => {
      const problems: Problem[] = [];
      const seen = new Set<string>();
      const todo: { itemId: string; month: number; value: string | number }[] = [];
      for (const c of changes) {
        const found = findItem(view, c.itemId);
        if (!found) {
          problems.push({ code: 'FILA_NO_ENCONTRADA', msg: `fila ${c.itemId}, mes ${c.month}: no existe en este plan` });
          continue;
        }
        const { item } = found;
        if (!Number.isInteger(c.month) || c.month < 1 || c.month > 12) {
          problems.push({ code: 'BAD_MONTH', msg: `${rowLabel(item)}: mes ${c.month} inválido (de 1 a 12)` });
          continue;
        }
        const key = `${c.itemId}:${c.month}`;
        if (seen.has(key)) {
          problems.push({ code: 'CAMBIO_DUPLICADO', msg: `${rowLabel(item)}, mes ${c.month}: aparece más de una vez` });
          continue;
        }
        seen.add(key);
        const cur = item.cells[c.month - 1];
        if (c.expected !== undefined && c.expected !== cur) {
          problems.push({
            code: 'EXPECTED_MISMATCH',
            msg: `${rowLabel(item)}, mes ${c.month}: esperaba ${c.expected} pero el valor actual es ${cur}`,
          });
          continue;
        }
        const parsed = parseCellValue(item, c.month, c.value);
        if (isProblem(parsed)) {
          problems.push(parsed);
          continue;
        }
        todo.push({ itemId: c.itemId, month: c.month, value: c.value });
      }
      rejectIfProblems(problems);
      for (const t of todo) await setCell(tx, userId, t.itemId, t.month, t.value);
      return {};
    },
  });
  return singlePlanResult(out);
}

// ───────────────────────────── add_plan_row ─────────────────────────────

export interface AddRowInput {
  period: string; // etiqueta o id
  kind: 'income' | 'expense';
  concept: string;
  values?: { month: number; value: string | number }[];
  allowDuplicate?: boolean;
}

export async function addPlanRow(db: Db, userId: string, planId: string, input: AddRowInput, dryRun = false) {
  const concept = input.concept.trim();
  if (!concept) throw new ValidationError('CONCEPT_REQUIRED', 'El concepto no puede estar vacío');
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun,
    apply: async (tx, [view]) => {
      const wanted = input.period.trim().toLowerCase();
      const period = view.periods.find((p) => p.id === input.period) ?? view.periods.find((p) => p.label.toLowerCase() === wanted);
      if (!period) {
        throw new NotFoundError(`cobro "${input.period}" (cobros del plan: ${view.periods.map((p) => p.label).join(', ')})`);
      }
      const dup = period.items.filter((i) => i.concept.trim().toLowerCase() === concept.toLowerCase());
      if (dup.length && !input.allowDuplicate) {
        throw new ValidationError(
          'FILA_DUPLICADA',
          `Ya existe en "${period.label}" una fila "${concept}" (${dup.map((d) => `${d.kind} ${d.id}`).join(', ')}). Edítala con set_plan_cells o repite con allowDuplicate: true si quieres otra con el mismo nombre.`,
        );
      }
      const problems: Problem[] = [];
      const months = new Set<number>();
      const parsed: { month: number; value: string | number }[] = [];
      for (const v of input.values ?? []) {
        if (!Number.isInteger(v.month) || v.month < 1 || v.month > 12) {
          problems.push({ code: 'BAD_MONTH', msg: `fila "${concept}": mes ${v.month} inválido (de 1 a 12)` });
          continue;
        }
        if (months.has(v.month)) {
          problems.push({ code: 'CAMBIO_DUPLICADO', msg: `fila "${concept}", mes ${v.month}: aparece más de una vez` });
          continue;
        }
        months.add(v.month);
        const p = parseCellValue({ id: '(nueva)', concept }, v.month, v.value);
        if (isProblem(p)) problems.push(p);
        else parsed.push(v);
      }
      rejectIfProblems(problems);
      const itemId = await addItem(tx, userId, planId, { periodId: period.id, kind: input.kind, concept });
      for (const v of parsed) await setCell(tx, userId, itemId, v.month, v.value);
      return { itemId: dryRun ? null : itemId, period: period.label };
    },
  });
  return singlePlanResult(out);
}

// ───────────────────────────── clear_plan_override ─────────────────────────────

export async function clearPlanOverride(db: Db, userId: string, planId: string, itemId: string, months: number[], dryRun = false) {
  if (!months.length) throw new ValidationError('NO_MONTHS', 'Indica al menos un mes');
  months.forEach(checkMonth);
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun,
    apply: async (tx, [view]) => {
      const found = findItem(view, itemId);
      if (!found) throw new NotFoundError(`fila ${itemId} (no pertenece a este plan)`);
      if (!found.item.auto) {
        throw new ValidationError('NOT_AUTO_ITEM', `${rowLabel(found.item)}: solo las filas automáticas ("Otros gastos") tienen valor calculado al que volver`);
      }
      const already = [...new Set(months)].filter((m) => !found.item.overrides[m - 1]);
      for (const m of new Set(months)) await clearOverride(tx, userId, itemId, m);
      return { alreadyCalculated: already };
    },
  });
  const res = singlePlanResult(out);
  if ((res as any).alreadyCalculated?.length) res.notes.push(`Los meses ${(res as any).alreadyCalculated.join(', ')} ya usaban el valor calculado.`);
  return res;
}

// ───────────────────────────── update_plan_row ─────────────────────────────

export async function updatePlanRow(
  db: Db, userId: string, planId: string,
  input: { itemId: string; concept?: string; position?: number }, dryRun = false,
) {
  if (input.concept === undefined && input.position === undefined) {
    throw new ValidationError('NO_CHANGES', 'Indica concept y/o position');
  }
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun,
    apply: async (tx, [view]) => {
      const found = findItem(view, input.itemId);
      if (!found) throw new NotFoundError(`fila ${input.itemId} (no pertenece a este plan)`);
      const { item } = found;
      if (input.concept !== undefined) {
        const c = input.concept.trim();
        if (!c) throw new ValidationError('CONCEPT_REQUIRED', 'El concepto no puede estar vacío');
        if (item.auto && c !== item.concept) {
          throw new ValidationError('AUTO_ITEM', `${rowLabel(item)}: la fila automática no se renombra`);
        }
        if (c !== item.concept) await renameItem(tx, userId, input.itemId, c);
      }
      let finalPosition: number | undefined;
      if (input.position !== undefined) {
        // Posición (desde 0) entre las filas del mismo cobro y tipo, en el orden en que se muestran.
        const sibs = (await tx.query('SELECT id FROM plan_items WHERE period_id=$1 AND kind=$2 ORDER BY sort, concept, id', [found.periodId, item.kind])).rows.map((r: any) => r.id as string);
        const pos = Math.max(0, Math.min(input.position, sibs.length - 1));
        const order = sibs.filter((id) => id !== input.itemId);
        order.splice(pos, 0, input.itemId);
        for (let i = 0; i < order.length; i++) await tx.query('UPDATE plan_items SET sort=$2 WHERE id=$1', [order[i], i]);
        finalPosition = pos;
      }
      return { itemId: input.itemId, position: finalPosition };
    },
  });
  return singlePlanResult(out);
}

// ───────────────────────────── delete_plan_row ─────────────────────────────

export async function deletePlanRow(db: Db, userId: string, planId: string, itemId: string, opts: { confirm?: boolean; dryRun?: boolean } = {}) {
  if (!opts.dryRun && opts.confirm !== true) {
    throw new ValidationError('CONFIRM_REQUIRED', 'Borrar una fila exige confirm: true (simula primero con dryRun y confirma con el usuario)');
  }
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun: opts.dryRun,
    apply: async (tx: Tx, [view]) => {
      const found = findItem(view, itemId);
      if (!found) throw new NotFoundError(`fila ${itemId} (no pertenece a este plan)`);
      if (found.item.auto) {
        throw new ValidationError('AUTO_ITEM', `${rowLabel(found.item)}: la fila automática no se borra (se calcula con los gastos puntuales)`);
      }
      // Las líneas ya ejecutadas son movimientos del flujo (clave exec:item:<id>:AAAA-MM): no se tocan.
      const exec = await tx.query(`SELECT COUNT(*)::int AS n FROM transactions WHERE user_id=$1 AND import_key LIKE $2`, [userId, `exec:item:${itemId}:%`]);
      await removeItem(tx, userId, itemId);
      return { deletedItemId: itemId, concept: found.item.concept, executedMovements: exec.rows[0].n as number };
    },
  });
  const res = singlePlanResult(out);
  if (res.executedMovements > 0) {
    res.notes.push(`La fila tenía ${res.executedMovements} línea(s) ya ejecutadas: sus movimientos del flujo NO se borraron.`);
  }
  return res;
}

// ───────────────────────────── adjust_plan_percent ─────────────────────────────

export async function adjustPlanPercent(
  db: Db, userId: string, planId: string,
  input: { pct: number; itemIds?: string[]; months?: number[] }, dryRun = false,
) {
  if (!Number.isFinite(input.pct) || input.pct <= -100 || input.pct > 1000) {
    throw new ValidationError('BAD_PERCENT', 'pct debe estar entre -100 (exclusivo) y 1000');
  }
  const months = input.months?.length ? [...new Set(input.months)] : Array.from({ length: 12 }, (_, i) => i + 1);
  months.forEach(checkMonth);
  const out = await runEdit(db, userId, {
    planIds: [planId],
    dryRun,
    apply: async (tx, [view]) => {
      const all = view.periods.flatMap((p) => p.items);
      let ids: string[];
      if (input.itemIds?.length) {
        const problems: Problem[] = [];
        for (const id of input.itemIds) {
          const it = all.find((i) => i.id === id);
          if (!it) problems.push({ code: 'FILA_NO_ENCONTRADA', msg: `fila ${id}: no existe en este plan` });
          else if (it.auto) problems.push({ code: 'AUTO_ITEM', msg: `${rowLabel(it)}: las filas automáticas no se ajustan por porcentaje` });
        }
        rejectIfProblems(problems);
        ids = input.itemIds;
      } else {
        ids = all.filter((i) => !i.auto).map((i) => i.id);
      }
      await applyAdjust(tx, userId, planId, { itemIds: ids, months, pct: input.pct });
      return { rowsAdjusted: ids.length, months };
    },
  });
  const res = singlePlanResult(out);
  res.notes.push('El ajuste redondea al guaraní, no baja de 0 y reemplaza las fórmulas de esas celdas por el monto resultante.');
  return res;
}
