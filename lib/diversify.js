// Diversification Check-In (Dec 2026): a pass/fail check on Checkup for classes where the teacher turns it on.
// It looks at what a student holds right now, at current prices:
//
//   five   owns 5 or more different stocks              long positions in stocks (ETFs, bonds, crypto don't count)
//   max20  no single holding is more than 20%           every long or short position, as a share of total
//                                                       portfolio value (cash and the money market don't count)
//
// Nothing new is stored: it is worked out from positions and prices each time.

export const MIN_STOCKS = 5;
export const MAX_PCT = 20;

// holds: [{ sym, kind, side, v }] with v = the position's value now; total = whole portfolio value.
export function checkDiversify(holds, total) {
  const stocks = new Set(holds.filter(h => h.side === 'long' && h.kind === 'stock' && h.v > 0.005).map(h => h.sym)).size;
  let big = { sym: null, w: 0 };
  if (total > 0) for (const h of holds) { const w = Math.abs(h.v) / total * 100; if (w > big.w) big = { sym: h.sym, w }; }
  const five = stocks >= MIN_STOCKS;
  // Round to a tenth so a position that shows as 20.0% passes.
  const max20 = !!big.sym && Math.round(big.w * 10) / 10 <= MAX_PCT;   // nothing owned yet doesn't count
  return { stocks, big: { sym: big.sym, w: Math.round(big.w * 10) / 10 }, five, max20, pass: five && max20 };
}

// Each student's check, valued with the standings prices (falls back to cost when a price is missing).
// values: Map(student_id -> portfolio value)   quotes: { SYM: { p } }
export async function diversify(sql, ids, values, quotes) {
  if (!ids.length) return {};
  const pos = await sql`select p.student_id as sid, p.sym, p.side, p.shares, p.basis, coalesce(y.kind, 'stock') as kind
    from positions p left join symbols y on y.sym = p.sym where p.student_id = any(${ids})`;
  const by = Object.fromEntries(ids.map(id => [id, []]));
  for (const p of pos) {
    const px = quotes[p.sym] && quotes[p.sym].p > 0 ? quotes[p.sym].p : p.basis;
    const v = p.side === 'long' ? p.shares * px : p.shares * (2 * p.basis - px);
    by[p.sid].push({ sym: p.sym, kind: p.kind, side: p.side, v });
  }
  return Object.fromEntries(ids.map(id => [id, checkDiversify(by[id], values.get(id) || 0)]));
}

// Students whose class has it on (a teacher's practice portfolio: any of their classes).
export async function diversifyOn(sql, ids) {
  if (!ids.length) return new Set();
  const rows = await sql`
    select st.id from students st join sections se on se.id = st.section_id
    where st.id = any(${ids}) and (se.diversify
      or (st.practice and exists (select 1 from sections o where o.teacher_id = se.teacher_id and o.diversify and o.active)))`;
  return new Set(rows.map(r => r.id));
}
