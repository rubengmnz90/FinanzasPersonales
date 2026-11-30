import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTestDb, makeUser, type TestCtx } from '../../test/helpers';
import { NotFoundError, ValidationError, withTx } from '../../db/client';
import { auditCtx } from '../../db/context';
import { revertAction, listAudit } from '../audit/service';
import { createPlannedExpense, listPlannedExpenses } from '../planned-expenses/service';
import { deletePlannedExpenseTool, updatePlannedExpenseTool } from '../planned-expenses/edit';
import { runEdit } from './edit-core';
import { addPlanRow, adjustPlanPercent, clearPlanOverride, deletePlanRow, setPlanCells, updatePlanRow } from './edit';
import { clonePlanTool, createPlanTool } from './lifecycle';
import { addItem, createPlan, getPlanView, setCell } from './service';

let ctx: TestCtx;
let a: string;
let b: string;
beforeAll(async () => {
  ctx = await makeTestDb();
  a = await makeUser(ctx.db);
  b = await makeUser(ctx.db);
});
afterAll(async () => {
  await ctx.close();
});

/** Ejecuta como lo hace el MCP: con el autor anotado para el historial. */
const as = <T>(user: string, fn: () => Promise<T>) => auditCtx.run({ actor: 'ia: test', userId: user }, fn);

async function setup(user = a, year = 2026) {
  const plan = await createPlan(ctx.db, user, {
    year,
    name: `Base ${Math.random().toString(36).slice(2, 7)}`,
    periods: [{ label: 'Fin de mes', dayOfMonth: 30 }, { label: 'Quincena', dayOfMonth: 15 }],
  });
  const v = await getPlanView(ctx.db, user, plan.id);
  const fin = v.periods[0].id;
  const qui = v.periods[1].id;
  const id = async (periodId: string, kind: 'income' | 'expense', concept: string, amount: number, auto = false) => {
    const itemId = await addItem(ctx.db, user, plan.id, { periodId, kind, concept, autoSource: auto ? 'planned_expenses' : null });
    if (!auto) for (let m = 1; m <= 12; m++) await setCell(ctx.db, user, itemId, m, amount);
    return itemId;
  };
  const hon = await id(fin, 'income', 'Honorarios', 5_000_000);
  const alq = await id(fin, 'expense', 'Alquiler', 1_000_000);
  const sup = await id(qui, 'expense', 'Super', 800_000);
  const otrosFin = await id(fin, 'expense', 'Otros gastos', 0, true);
  const otrosQui = await id(qui, 'expense', 'Otros gastos', 0, true);
  return { plan, fin, qui, hon, alq, sup, otrosFin, otrosQui };
}

const nets = (v: Awaited<ReturnType<typeof getPlanView>>) => v.periods.flatMap((p) => p.totals.net);
const strip = (v: Awaited<ReturnType<typeof getPlanView>>) => JSON.parse(JSON.stringify(v));

describe('set_plan_cells', () => {
  it('cambia varias celdas de varias filas, conserva la fórmula y devuelve antes/después y neto', async () => {
    const s = await setup();
    const r = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [
      { itemId: s.alq, month: 1, value: '=883114-223313', expected: 1_000_000 },
      { itemId: s.sup, month: 2, value: 750_000 },
    ]));
    expect(r.saved).toBe(true);
    expect(r.txId).toBeGreaterThan(0);
    expect(r.changes.map((c) => [c.concept, c.month, c.before, c.after])).toEqual([
      ['Alquiler', 1, 1_000_000, 659_801],
      ['Super', 2, 800_000, 750_000],
    ]);
    expect(r.changes[0].exprAfter).toBe('=883114-223313');
    expect(r.net).toEqual([
      { period: 'Fin de mes', month: 1, before: 4_000_000, after: 4_340_199, diff: 340_199 },
      { period: 'Quincena', month: 2, before: -800_000, after: -750_000, diff: 50_000 },
    ]);
    const v = await getPlanView(ctx.db, a, s.plan.id);
    expect(v.periods[0].items.find((i) => i.id === s.alq)!.exprs[0]).toBe('=883114-223313');
  });

  it('dryRun no guarda nada pero devuelve el mismo resumen', async () => {
    const s = await setup();
    const before = strip(await getPlanView(ctx.db, a, s.plan.id));
    const r = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 3, value: 900_000 }], true));
    expect(r.dryRun).toBe(true);
    expect(r.saved).toBe(false);
    expect(r.txId).toBeNull();
    expect(r.net).toEqual([{ period: 'Fin de mes', month: 3, before: 4_000_000, after: 4_100_000, diff: 100_000 }]);
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(before);
    expect((await listAudit(ctx.db, a, { limit: 5 })).actions.every((x) => !x.summary.includes('900000'))).toBe(true);
  });

  it('fórmula inválida: rechaza todo e indica fila, mes y motivo', async () => {
    const s = await setup();
    const before = strip(await getPlanView(ctx.db, a, s.plan.id));
    const err = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [
      { itemId: s.alq, month: 1, value: 1 },
      { itemId: s.sup, month: 4, value: '=12+abc' },
    ])).catch((e) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(err.code).toBe('FORMULA_INVALIDA');
    expect(err.detail).toContain('Super');
    expect(err.detail).toContain('mes 4');
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(before);
  });

  it('rechaza decimales y montos fuera de rango', async () => {
    const s = await setup();
    const e1 = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 1, value: 10.5 }]).catch((e) => e);
    expect(e1.code).toBe('MONTO_INVALIDO');
    const e2 = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 1, value: '=99999999999+99999999999999' }]).catch((e) => e);
    expect(e2.code).toBe('MONTO_INVALIDO');
  });

  it('expected desactualizado: rechaza todo e informa el valor actual', async () => {
    const s = await setup();
    const before = strip(await getPlanView(ctx.db, a, s.plan.id));
    const err = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [
      { itemId: s.alq, month: 1, value: 1, expected: 1_000_000 },
      { itemId: s.sup, month: 2, value: 2, expected: 123 },
    ])).catch((e) => e);
    expect(err.code).toBe('EXPECTED_MISMATCH');
    expect(err.detail).toContain('esperaba 123');
    expect(err.detail).toContain('valor actual es 800000');
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(before);
  });

  it('fila de otro usuario o de otro plan: no existe; plan ajeno: no encontrado', async () => {
    const s = await setup();
    const o = await setup(b);
    const before = strip(await getPlanView(ctx.db, a, s.plan.id));
    const e1 = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 1, value: 5 }, { itemId: o.alq, month: 1, value: 5 }]).catch((e) => e);
    expect(e1.code).toBe('FILA_NO_ENCONTRADA');
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(before);
    const e2 = await setPlanCells(ctx.db, a, o.plan.id, [{ itemId: o.alq, month: 1, value: 5 }]).catch((e) => e);
    expect(e2).toBeInstanceOf(NotFoundError);
    expect((await getPlanView(ctx.db, b, o.plan.id)).periods[0].items.find((i) => i.id === o.alq)!.cells[0]).toBe(1_000_000);
  });

  it('cambios repetidos y mes inválido se rechazan', async () => {
    const s = await setup();
    const e1 = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 1, value: 1 }, { itemId: s.alq, month: 1, value: 2 }]).catch((e) => e);
    expect(e1.code).toBe('CAMBIO_DUPLICADO');
    const e2 = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 13, value: 1 }]).catch((e) => e);
    expect(e2.code).toBe('BAD_MONTH');
  });

  it('en la fila automática crea un valor manual y lo avisa', async () => {
    const s = await setup();
    const r = await setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.otrosFin, month: 5, value: 70_000 }]);
    expect(r.changes[0]).toMatchObject({ concept: 'Otros gastos', overrideBefore: false, overrideAfter: true, after: 70_000 });
    expect(r.notes.join(' ')).toContain('clear_plan_override');
  });

  it('valores iguales a los actuales: sin cambios y sin acción en el historial', async () => {
    const s = await setup();
    const r = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [{ itemId: s.alq, month: 1, value: 1_000_000 }]));
    expect(r.saved).toBe(false);
    expect(r.txId).toBeNull();
    expect(r.notes.join(' ')).toContain('Sin cambios');
  });
});

describe('atomicidad', () => {
  it('si falla a mitad de la operación no se guarda ningún cambio ni queda historial', async () => {
    const s = await setup();
    const before = strip(await getPlanView(ctx.db, a, s.plan.id));
    const auditBefore = (await ctx.db.query('SELECT COUNT(*)::int AS n FROM audit_log')).rows[0].n;
    const err = await as(a, () => runEdit(ctx.db, a, {
      planIds: [s.plan.id],
      apply: async (tx) => {
        await setCell(tx, a, s.alq, 1, 111);
        await setCell(tx, a, s.sup, 1, 222);
        throw new Error('falla a mitad');
      },
    })).catch((e) => e);
    expect(err.message).toBe('falla a mitad');
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(before);
    expect((await ctx.db.query('SELECT COUNT(*)::int AS n FROM audit_log')).rows[0].n).toBe(auditBefore);
  });
});

describe('add_plan_row', () => {
  it('crea la fila con sus montos y devuelve el itemId', async () => {
    const s = await setup();
    const r = await as(a, () => addPlanRow(ctx.db, a, s.plan.id, { period: 'fin de mes', kind: 'expense', concept: 'Seguro', values: [{ month: 1, value: 155_500 }, { month: 2, value: '=100000+55500' }] }));
    expect(r.itemId).toBeTruthy();
    expect(r.changes.map((c) => [c.month, c.after])).toEqual([[1, 155_500], [2, 155_500]]);
    expect(r.net.map((n) => n.diff)).toEqual([-155_500, -155_500]);
    const v = await getPlanView(ctx.db, a, s.plan.id);
    const it = v.periods[0].items.find((i) => i.id === r.itemId)!;
    expect(it.concept).toBe('Seguro');
    expect(it.exprs[1]).toBe('=100000+55500');
  });

  it('acepta el cobro por id; rechaza cobro inexistente', async () => {
    const s = await setup();
    const r = await addPlanRow(ctx.db, a, s.plan.id, { period: s.qui, kind: 'income', concept: 'Extra' });
    expect(r.period).toBe('Quincena');
    const e = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Semanal', kind: 'expense', concept: 'X' }).catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
  });

  it('rechaza concepto repetido en el cobro salvo allowDuplicate', async () => {
    const s = await setup();
    const e = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'alquiler' }).catch((x) => x);
    expect(e.code).toBe('FILA_DUPLICADA');
    expect(e.detail).toContain(s.alq);
    const ok = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'alquiler', allowDuplicate: true });
    expect(ok.itemId).not.toBe(s.alq);
  });

  it('dryRun no crea nada; fórmula inválida no deja la fila a medias', async () => {
    const s = await setup();
    const n0 = (await getPlanView(ctx.db, a, s.plan.id)).periods[0].items.length;
    const d = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'Nuevo', values: [{ month: 1, value: 10 }] }, true);
    expect(d.saved).toBe(false);
    expect(d.itemId).toBeNull();
    const e = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'Nuevo', values: [{ month: 1, value: '=1+' }] }).catch((x) => x);
    expect(e.code).toBe('FORMULA_INVALIDA');
    expect((await getPlanView(ctx.db, a, s.plan.id)).periods[0].items.length).toBe(n0);
  });

  it('plan de otro usuario: no encontrado', async () => {
    const o = await setup(b);
    const e = await addPlanRow(ctx.db, a, o.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'Hack' }).catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
  });
});

describe('escenario completo (neto de los 24 cobros no cambia) y deshacer', () => {
  it('crear 2 filas, compensar con set_plan_cells, simular, guardar, verificar y revertir todo', async () => {
    const s = await setup();
    const initial = strip(await getPlanView(ctx.db, a, s.plan.id));
    const initialNets = nets(initial);
    expect(initialNets).toHaveLength(24);

    // 1) Fin de mes: gasto de 155.500 de enero a abril
    const r1 = await as(a, () => addPlanRow(ctx.db, a, s.plan.id, {
      period: 'Fin de mes', kind: 'expense', concept: 'Gasto nuevo A', values: [1, 2, 3, 4].map((month) => ({ month, value: 155_500 })),
    }));
    // 2) Quincena: gasto de 55.000 en los 12 meses
    const r2 = await as(a, () => addPlanRow(ctx.db, a, s.plan.id, {
      period: 'Quincena', kind: 'expense', concept: 'Gasto nuevo B', values: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, value: 55_000 })),
    }));
    expect(nets(await getPlanView(ctx.db, a, s.plan.id))).not.toEqual(initialNets);

    // 3) compensar reduciendo otras filas
    const changes = [
      ...[1, 2, 3, 4].map((month) => ({ itemId: s.alq, month, value: 1_000_000 - 155_500, expected: 1_000_000 })),
      ...Array.from({ length: 12 }, (_, i) => ({ itemId: s.sup, month: i + 1, value: 800_000 - 55_000, expected: 800_000 })),
    ];
    // 4) simular: el neto de cada cobro vuelve al inicial
    const sim = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, changes, true));
    expect(sim.saved).toBe(false);
    expect(sim.net).toHaveLength(16);
    for (const n of sim.net) {
      expect(n.diff).toBe(n.period === 'Fin de mes' ? 155_500 : 55_000);
    }
    expect(sim.grand.diff).toBe(4 * 155_500 + 12 * 55_000);

    // 5) guardar y verificar con get_plan
    const r3 = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, changes));
    expect(r3.saved).toBe(true);
    expect(nets(await getPlanView(ctx.db, a, s.plan.id))).toEqual(initialNets);

    // 6) revertir las tres operaciones (cada una es UNA acción) y comprobar que queda como al inicio
    const ids = [r3.txId!, r2.txId!, r1.txId!];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) await revertAction(ctx.db, a, id);
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(initial);
  });

  it('una operación con varios cambios se deshace completa con un solo revert', async () => {
    const s = await setup();
    const initial = strip(await getPlanView(ctx.db, a, s.plan.id));
    const r = await as(a, () => setPlanCells(ctx.db, a, s.plan.id, [
      { itemId: s.alq, month: 1, value: 1 }, { itemId: s.alq, month: 2, value: '=2+2' }, { itemId: s.sup, month: 3, value: 3 },
    ]));
    await revertAction(ctx.db, a, r.txId!);
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(initial);
  });
});

describe('clear_plan_override y "Otros gastos" en 0 (Proyección 2027)', () => {
  it('con valor manual en 0 un gasto puntual no se refleja; clear_plan_override lo corrige', async () => {
    const s = await setup(a, 2027);
    // Reproduce el estado de los datos reales: manual = 0 en todos los meses
    for (let m = 1; m <= 12; m++) {
      await setCell(ctx.db, a, s.otrosFin, m, 0);
      await setCell(ctx.db, a, s.otrosQui, m, 0);
    }
    await createPlannedExpense(ctx.db, a, { concept: 'Dentista', amount: 200_000 as any, rawAmount: 200_000, periodLabel: 'Quincena', dueDate: '2027-03-15' } as any);
    const v0 = await getPlanView(ctx.db, a, s.plan.id);
    const o0 = v0.periods[1].items.find((i) => i.id === s.otrosQui)!;
    expect(o0.overrides.every(Boolean)).toBe(true);
    expect(o0.cells[2]).toBe(0);
    expect(o0.computed[2]).toBe(200_000);

    const sim = await clearPlanOverride(ctx.db, a, s.plan.id, s.otrosQui, [3], true);
    expect(sim.net).toEqual([{ period: 'Quincena', month: 3, before: -800_000, after: -1_000_000, diff: -200_000 }]);
    const res = await as(a, () => clearPlanOverride(ctx.db, a, s.plan.id, s.otrosQui, [3, 4]));
    expect(res.saved).toBe(true);
    expect(res.notes.join(' ')).toBe(''); // ningún mes estaba ya calculado
    const o1 = (await getPlanView(ctx.db, a, s.plan.id)).periods[1].items.find((i) => i.id === s.otrosQui)!;
    expect(o1.cells[2]).toBe(200_000);
    expect(o1.overrides[2]).toBe(false);
    // se puede deshacer
    await revertAction(ctx.db, a, res.txId!);
    expect((await getPlanView(ctx.db, a, s.plan.id)).periods[1].items.find((i) => i.id === s.otrosQui)!.overrides[2]).toBe(true);
  });

  it('solo aplica a filas automáticas y avisa de meses ya calculados', async () => {
    const s = await setup();
    const e = await clearPlanOverride(ctx.db, a, s.plan.id, s.alq, [1]).catch((x) => x);
    expect(e.code).toBe('NOT_AUTO_ITEM');
    const r = await clearPlanOverride(ctx.db, a, s.plan.id, s.otrosFin, [1, 2]);
    expect(r.saved).toBe(false);
    expect(r.notes.join(' ')).toContain('ya usaban el valor calculado');
  });
});

describe('update_plan_row / delete_plan_row', () => {
  it('renombra y reordena', async () => {
    const s = await setup();
    const extra = await addPlanRow(ctx.db, a, s.plan.id, { period: 'Fin de mes', kind: 'expense', concept: 'Zeta' });
    const r = await as(a, () => updatePlanRow(ctx.db, a, s.plan.id, { itemId: extra.itemId!, concept: 'Alfa', position: 0 }));
    expect(r.saved).toBe(true);
    const items = (await getPlanView(ctx.db, a, s.plan.id)).periods[0].items.filter((i) => i.kind === 'expense');
    expect(items[0].concept).toBe('Alfa');
    expect(items.map((i) => i.concept)).toEqual(['Alfa', 'Alquiler', 'Otros gastos']);
    await revertAction(ctx.db, a, r.txId!);
    const back = (await getPlanView(ctx.db, a, s.plan.id)).periods[0].items.filter((i) => i.kind === 'expense');
    expect(back.map((i) => i.concept)).toEqual(['Alquiler', 'Otros gastos', 'Zeta']);
  });

  it('exige algo que cambiar y no renombra la fila automática', async () => {
    const s = await setup();
    expect((await updatePlanRow(ctx.db, a, s.plan.id, { itemId: s.alq }).catch((x) => x)).code).toBe('NO_CHANGES');
    expect((await updatePlanRow(ctx.db, a, s.plan.id, { itemId: s.otrosFin, concept: 'Otro' }).catch((x) => x)).code).toBe('AUTO_ITEM');
  });

  it('borrar exige confirm; con dryRun no; conserva movimientos ejecutados y se deshace', async () => {
    const s = await setup();
    const initial = strip(await getPlanView(ctx.db, a, s.plan.id));
    expect((await deletePlanRow(ctx.db, a, s.plan.id, s.alq).catch((x) => x)).code).toBe('CONFIRM_REQUIRED');
    const sim = await deletePlanRow(ctx.db, a, s.plan.id, s.alq, { dryRun: true });
    expect(sim.saved).toBe(false);
    expect(sim.net).toHaveLength(12);
    // una línea ya ejecutada de esa fila (clave exec:item:<id>:AAAA-MM)
    const acc = await ctx.db.query(
      `INSERT INTO transactions(user_id,date,item,kind,amount,import_key) VALUES ($1,'2026-01-01','Alquiler','expense',1000000,$2) RETURNING id`,
      [a, `exec:item:${s.alq}:2026-01`],
    );
    const del = await as(a, () => deletePlanRow(ctx.db, a, s.plan.id, s.alq, { confirm: true }));
    expect(del.saved).toBe(true);
    expect(del.executedMovements).toBe(1);
    expect(del.notes.join(' ')).toContain('NO se borraron');
    expect((await ctx.db.query('SELECT 1 FROM transactions WHERE id=$1', [acc.rows[0].id])).rowCount).toBe(1);
    expect((await getPlanView(ctx.db, a, s.plan.id)).periods[0].items.some((i) => i.id === s.alq)).toBe(false);
    await revertAction(ctx.db, a, del.txId!);
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(initial);
  });

  it('no borra la fila automática ni filas de otro usuario', async () => {
    const s = await setup();
    const o = await setup(b);
    expect((await deletePlanRow(ctx.db, a, s.plan.id, s.otrosFin, { confirm: true }).catch((x) => x)).code).toBe('AUTO_ITEM');
    const e = await deletePlanRow(ctx.db, a, s.plan.id, o.alq, { confirm: true }).catch((x) => x);
    expect(e).toBeInstanceOf(NotFoundError);
    expect((await getPlanView(ctx.db, b, o.plan.id)).periods[0].items.some((i) => i.id === o.alq)).toBe(true);
  });
});

describe('gastos puntuales: update_planned_expense / delete_planned_expense', () => {
  it('edita monto y fecha; muestra el efecto en el neto; se deshace', async () => {
    const s = await setup();
    const pe = await createPlannedExpense(ctx.db, a, { concept: 'Celular', rawAmount: 100_000, periodLabel: 'Quincena', dueDate: '2026-03-15' });
    const sim = await updatePlannedExpenseTool(ctx.db, a, pe.id, { amount: 150_000, dueDate: '2026-04-15' }, true);
    expect(sim.saved).toBe(false);
    const net = sim.plans.find((p) => p.plan.id === s.plan.id)!.net;
    expect(net).toEqual([
      { period: 'Quincena', month: 3, before: -900_000, after: -800_000, diff: 100_000 },
      { period: 'Quincena', month: 4, before: -800_000, after: -950_000, diff: -150_000 },
    ]);
    expect((await listPlannedExpenses(ctx.db, a))[0].amount).toBe(100_000);
    const r = await as(a, () => updatePlannedExpenseTool(ctx.db, a, pe.id, { amount: '=100000+50000', concept: 'Celular nuevo' }));
    expect(r.saved).toBe(true);
    expect(r.expense.after).toMatchObject({ amount: 150_000, concept: 'Celular nuevo' });
    await revertAction(ctx.db, a, r.txId!);
    expect((await listPlannedExpenses(ctx.db, a)).find((x) => x.id === pe.id)).toMatchObject({ amount: 100_000, concept: 'Celular' });
  });

  it('rechaza fórmula inválida, gastos realizados, de otro usuario o sin cambios', async () => {
    await setup();
    const pe = await createPlannedExpense(ctx.db, a, { concept: 'Agua', rawAmount: 50_000, periodLabel: 'Fin de mes', dueDate: '2026-05-30' });
    expect((await updatePlannedExpenseTool(ctx.db, a, pe.id, { amount: '=1+' }).catch((x) => x)).code).toBe('FORMULA_INVALIDA');
    expect((await updatePlannedExpenseTool(ctx.db, a, pe.id, {}).catch((x) => x)).code).toBe('NO_CHANGES');
    expect(await updatePlannedExpenseTool(ctx.db, b, pe.id, { amount: 1 }).catch((x) => x)).toBeInstanceOf(NotFoundError);
    await ctx.db.query('UPDATE planned_expenses SET done=true WHERE id=$1', [pe.id]);
    expect((await updatePlannedExpenseTool(ctx.db, a, pe.id, { amount: 1 }).catch((x) => x)).code).toBe('EXPENSE_DONE');
    expect((await deletePlannedExpenseTool(ctx.db, a, pe.id, { confirm: true }).catch((x) => x)).code).toBe('EXPENSE_DONE');
  });

  it('borrar exige confirm, respeta dryRun y se deshace', async () => {
    await setup();
    const pe = await createPlannedExpense(ctx.db, a, { concept: 'Luz', rawAmount: 80_000, periodLabel: 'Fin de mes', dueDate: '2026-06-30' });
    expect((await deletePlannedExpenseTool(ctx.db, a, pe.id).catch((x) => x)).code).toBe('CONFIRM_REQUIRED');
    await deletePlannedExpenseTool(ctx.db, a, pe.id, { dryRun: true });
    expect((await listPlannedExpenses(ctx.db, a)).some((x) => x.id === pe.id)).toBe(true);
    const r = await as(a, () => deletePlannedExpenseTool(ctx.db, a, pe.id, { confirm: true }));
    expect(r.saved).toBe(true);
    expect((await listPlannedExpenses(ctx.db, a)).some((x) => x.id === pe.id)).toBe(false);
    await revertAction(ctx.db, a, r.txId!);
    expect((await listPlannedExpenses(ctx.db, a)).some((x) => x.id === pe.id)).toBe(true);
  });
});

describe('create_plan / clone_plan / adjust_plan_percent', () => {
  it('create_plan crea con cobros; dryRun no; nombre repetido se rechaza; se deshace', async () => {
    const sim = await createPlanTool(ctx.db, a, { year: 2030, name: 'P2030', periods: [{ label: 'Fin de mes', dayOfMonth: 30 }] }, true);
    expect(sim.saved).toBe(false);
    expect((await ctx.db.query(`SELECT 1 FROM plans WHERE name='P2030'`)).rowCount).toBe(0);
    const r = await as(a, () => createPlanTool(ctx.db, a, { year: 2030, name: 'P2030', periods: [{ label: 'Fin de mes', dayOfMonth: 30 }, { label: 'Quincena', dayOfMonth: 15 }] }));
    expect(r.plan.id).toBeTruthy();
    expect(r.periods.map((p) => p.label)).toEqual(['Fin de mes', 'Quincena']);
    expect((await createPlanTool(ctx.db, a, { year: 2030, name: 'P2030', periods: [{ label: 'X', dayOfMonth: 1 }] }).catch((x) => x)).code).toBe('PLAN_EXISTS');
    expect((await createPlanTool(ctx.db, a, { year: 2030, name: 'Q', periods: [{ label: 'X', dayOfMonth: 1 }, { label: 'x', dayOfMonth: 2 }] }).catch((x) => x)).code).toBe('BAD_PERIODS');
    await revertAction(ctx.db, a, r.txId!);
    expect((await ctx.db.query(`SELECT 1 FROM plans WHERE name='P2030'`)).rowCount).toBe(0);
  });

  it('clone_plan copia todo, avisa de valores manuales, dryRun no crea y no clona planes ajenos', async () => {
    const s = await setup();
    await setCell(ctx.db, a, s.otrosFin, 1, 0); // valor manual
    const sim = await clonePlanTool(ctx.db, a, s.plan.id, { name: 'Clon', year: 2031 }, true);
    expect(sim.saved).toBe(false);
    expect((await ctx.db.query(`SELECT 1 FROM plans WHERE name='Clon'`)).rowCount).toBe(0);
    const r = await as(a, () => clonePlanTool(ctx.db, a, s.plan.id, { name: 'Clon', year: 2031 }));
    expect(r.plan.year).toBe(2031);
    expect(r.rows).toBe(5);
    expect(r.notes.join(' ')).toContain('clear_plan_override');
    const src = await getPlanView(ctx.db, a, s.plan.id);
    const cl = await getPlanView(ctx.db, a, r.plan.id!);
    expect(cl.grand.income).toBe(src.grand.income);
    const o = await setup(b);
    expect(await clonePlanTool(ctx.db, a, o.plan.id, { name: 'Robo' }).catch((x) => x)).toBeInstanceOf(NotFoundError);
    await revertAction(ctx.db, a, r.txId!);
    expect((await ctx.db.query(`SELECT 1 FROM plans WHERE name='Clon'`)).rowCount).toBe(0);
  });

  it('adjust_plan_percent ajusta filas no automáticas, simula, valida y se deshace', async () => {
    const s = await setup();
    const initial = strip(await getPlanView(ctx.db, a, s.plan.id));
    const sim = await adjustPlanPercent(ctx.db, a, s.plan.id, { pct: -10, itemIds: [s.alq], months: [1, 2] }, true);
    expect(sim.saved).toBe(false);
    expect(sim.changes.map((c) => [c.month, c.before, c.after])).toEqual([[1, 1_000_000, 900_000], [2, 1_000_000, 900_000]]);
    const r = await as(a, () => adjustPlanPercent(ctx.db, a, s.plan.id, { pct: 10 }));
    const v = await getPlanView(ctx.db, a, s.plan.id);
    expect(v.periods[0].items.find((i) => i.id === s.alq)!.cells[0]).toBe(1_100_000);
    expect(v.periods[0].items.find((i) => i.id === s.otrosFin)!.cells[0]).toBe(0);
    await revertAction(ctx.db, a, r.txId!);
    expect(strip(await getPlanView(ctx.db, a, s.plan.id))).toEqual(initial);
    expect((await adjustPlanPercent(ctx.db, a, s.plan.id, { pct: -100 }).catch((x) => x)).code).toBe('BAD_PERCENT');
    expect((await adjustPlanPercent(ctx.db, a, s.plan.id, { pct: 5, itemIds: [s.otrosFin] }).catch((x) => x)).code).toBe('AUTO_ITEM');
    expect((await adjustPlanPercent(ctx.db, a, s.plan.id, { pct: 5, itemIds: ['00000000-0000-0000-0000-000000000000'] }).catch((x) => x)).code).toBe('FILA_NO_ENCONTRADA');
  });
});

void withTx;

describe('rollover de año', () => {
  it('no arrastra valores manuales en 0 de "Otros gastos" y sí los manuales con monto', async () => {
    const { rolloverYear } = await import('./rollover');
    const s = await setup(a, 2045);
    await setCell(ctx.db, a, s.otrosFin, 1, 0); // manual en 0
    await setCell(ctx.db, a, s.otrosFin, 2, 70_000); // manual real
    const { plan } = await rolloverYear(ctx.db, a, { fromPlanId: s.plan.id, toYear: 2046, name: `Rollover ${Math.random()}` });
    const o = (await getPlanView(ctx.db, a, plan.id)).periods[0].items.find((i) => i.auto)!;
    expect(o.overrides[0]).toBe(false);
    expect(o.overrides[1]).toBe(true);
    expect(o.cells[1]).toBe(70_000);
  });
});
