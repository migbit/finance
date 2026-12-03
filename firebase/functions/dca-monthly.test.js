const assert = require("node:assert/strict");
const test = require("node:test");
const {
  calculateDailyInterest,
  fetchDailyCloseWithFallback,
  getMonthlyContributions,
  previousMonthRange,
  selectLastClose,
  normalizeAutomation,
  validateSufficientBalance,
} = require("./dca-monthly");

test("usa AGGH.DE como fallback quando EUNA.DE não devolve cotação", async () => {
  const attempts = [];
  const result = await fetchDailyCloseWithFallback(
    "test-key",
    ["EUNA.DE", "AGGH.DE"],
    new Date("2026-09-30T23:59:59Z"),
    async (_key, symbol) => {
      attempts.push(symbol);
      if (symbol === "EUNA.DE") throw new Error("sem dados");
      return { date: "2026-09-30", price: 48.25 };
    }
  );
  assert.deepEqual(attempts, ["EUNA.DE", "AGGH.DE"]);
  assert.deepEqual(result, { date: "2026-09-30", price: 48.25, symbol: "AGGH.DE" });
});

test("identifica o mês anterior antes de abrir o novo mês", () => {
  const range = previousMonthRange(new Date("2026-08-01T00:10:00Z"));
  assert.equal(range.id, "2026-07");
  assert.equal(range.currentId, "2026-08");
  assert.equal(range.end.toISOString(), "2026-07-31T23:59:59.999Z");
});

test("altera as contribuições mensais em outubro de 2026", () => {
  assert.deepEqual(getMonthlyContributions("2026-09"), { vwce: 120, aggh: 30 });
  assert.deepEqual(getMonthlyContributions("2026-10"), { vwce: 150, aggh: 50 });
  assert.deepEqual(getMonthlyContributions("2040-09"), { vwce: 150, aggh: 50 });
});

test("a configuração explícita altera a automação sem alterar o plano histórico", () => {
  const automation = normalizeAutomation({
    enabled: true, effectiveFrom: "2027-01", vwceAmountCents: 17500, agghAmountCents: 7500,
    annualInterestRate: 0.025, timezone: "Europe/Lisbon", day: 1, time: "01:10",
  });
  assert.deepEqual(getMonthlyContributions("2026-12", automation), { vwce: 120, aggh: 30 });
  assert.deepEqual(getMonthlyContributions("2027-01", automation), { vwce: 175, aggh: 75 });
});

test("a automação bloqueia saldo insuficiente sem produzir saldo negativo", () => {
  assert.throws(() => validateSufficientBalance(199.99, { vwce: 150, aggh: 50 }), (error) => {
    assert.equal(error.code, "insufficient_balance");
    assert.equal(error.requiredBalance, 200);
    return true;
  });
  assert.deepEqual(validateSufficientBalance(200, { vwce: 150, aggh: 50 }), { availableBalance: 200, requiredBalance: 200 });
});

test("o juro mensal aceita a taxa configurada", () => {
  const result = calculateDailyInterest(1000, [], new Date("2026-07-01T00:00:00Z"), new Date("2026-07-31T23:59:59Z"), 0.03);
  assert.equal(result.interest, Math.round(31 * 1000 * 0.03 / 365 * 100) / 100);
});

test("calcula juro diário e respeita uma alteração de saldo a meio do mês", () => {
  const result = calculateDailyInterest(1000, [{
    type: "set_balance",
    balance: 2000,
    effectiveAt: new Date("2026-07-16T10:00:00Z"),
  }], new Date("2026-07-01T00:00:00Z"), new Date("2026-07-31T23:59:59Z"));
  const expected = 15 * 1000 * 0.02 / 365 + 16 * 2000 * 0.02 / 365;
  assert.equal(result.interest, Math.round(expected * 100) / 100);
  assert.equal(result.closingBalanceBeforeInterest, 2000);
});

test("usa a última cotação disponível antes do fim do mês", () => {
  const quote = selectLastClose({
    "2026-08-03": { "4. close": "170" },
    "2026-07-31": { "4. close": "168.20" },
    "2026-07-30": { "4. close": "167" },
  }, new Date("2026-07-31T23:59:59Z"));
  assert.deepEqual(quote, { date: "2026-07-31", price: 168.2 });
});

test("pede as cotações em série e repete quando o Alpha Vantage limita pedidos", async () => {
  const calls = [];
  const sleeps = [];
  let inFlight = 0;
  let rateLimitedOnce = false;
  const fetcher = async (_key, symbol) => {
    inFlight += 1;
    assert.equal(inFlight, 1, "nunca deve haver dois pedidos em simultâneo");
    calls.push(symbol);
    await Promise.resolve();
    inFlight -= 1;
    if (symbol === "EUNA.DE" && !rateLimitedOnce) {
      rateLimitedOnce = true;
      const error = new Error("1 request per second");
      error.code = "rate_limited";
      throw error;
    }
    return { date: "2026-11-28", price: symbol === "VWCE.DE" ? 140 : 5 };
  };
  const quotes = await require("./dca-monthly").fetchMonthEndQuotes(
    "k", new Date("2026-11-30T23:59:59Z"), { fetcher, sleep: async (ms) => { sleeps.push(ms); } }
  );
  assert.deepEqual(calls, ["VWCE.DE", "EUNA.DE", "EUNA.DE"]);
  assert.equal(quotes.vwce.price, 140);
  assert.equal(quotes.aggh.symbol, "EUNA.DE");
  assert.ok(sleeps.length >= 2, "pausa entre pedidos e antes de repetir");
});

test("desiste depois de várias recusas por limite e usa o símbolo alternativo", async () => {
  const calls = [];
  const fetcher = async (_key, symbol) => {
    calls.push(symbol);
    if (symbol === "EUNA.DE") {
      const error = new Error("limite");
      error.code = "rate_limited";
      throw error;
    }
    return { date: "2026-11-28", price: 5 };
  };
  const result = await fetchDailyCloseWithFallback("k", ["EUNA.DE", "AGGH.DE"], new Date(), fetcher, async () => {});
  assert.equal(calls.filter((s) => s === "EUNA.DE").length, 4);
  assert.equal(result.symbol, "AGGH.DE");
});

test("um fecho atrasado mantém os movimentos de saldo do mês novo", () => {
  const { applyMovements } = require("./dca-monthly");
  assert.equal(applyMovements(500, [
    { type: "reinforcement", amount: -100, effectiveAt: new Date("2026-12-02T10:00:00Z") },
    { type: "deposit", amount: 50.25, effectiveAt: new Date("2026-12-02T09:00:00Z") },
  ]), 450.25);
  assert.equal(applyMovements(500, [
    { type: "set_balance", balance: 300, effectiveAt: new Date("2026-12-02T09:00:00Z") },
    { type: "deposit", amount: 10, effectiveAt: new Date("2026-12-02T10:00:00Z") },
  ]), 310);
});

// ---------- Firestore em memória, só com o que o fecho mensal usa ----------
function fakeFirestore(initial) {
  const admin = require("firebase-admin");
  const store = new Map(Object.entries(initial).map(([path, data]) => [path, structuredClone(data)]));
  const resolve = (value) => {
    if (value && value.constructor?.name === "ServerTimestampTransform") return new Date("2026-12-04T01:10:00Z");
    if (value && value.constructor?.name === "DeleteTransform") return undefined;
    return value;
  };
  const write = (path, data, merge) => {
    const base = merge ? { ...(store.get(path) || {}) } : {};
    for (const [key, value] of Object.entries(data)) {
      const resolved = resolve(value);
      if (resolved === undefined) delete base[key]; else base[key] = resolved;
    }
    store.set(path, base);
  };
  const snap = (path) => ({
    exists: store.has(path), id: path.split("/").pop(), ref: docRef(path),
    data: () => (store.has(path) ? structuredClone(store.get(path)) : undefined),
  });
  const docRef = (path) => ({
    path, get: async () => snap(path),
    set: async (data, opts) => write(path, data, opts?.merge),
    update: async (data) => write(path, data, true),
  });
  const asDate = (v) => (v?.toDate ? v.toDate() : v);
  const query = (name, filters = []) => ({
    where: (field, op, value) => query(name, [...filters, [field, op, value]]),
    orderBy: () => query(name, filters),
    get: async () => ({
      docs: [...store.keys()].filter((p) => p.startsWith(`${name}/`)).filter((p) => filters.every(([f, op, v]) => {
        const a = asDate(store.get(p)[f]); const b = asDate(v);
        return op === ">=" ? a >= b : op === "<=" ? a <= b : true;
      })).sort((x, y) => asDate(store.get(x).effectiveAt) - asDate(store.get(y).effectiveAt)).map(snap),
    }),
  });
  return {
    store,
    collection: (name) => ({ doc: (id) => docRef(`${name}/${id}`), ...query(name) }),
    runTransaction: async (fn) => fn({
      get: async (ref) => ref.get(),
      set: (ref, data, opts) => write(ref.path, data, opts?.merge),
      update: (ref, data) => write(ref.path, data, true),
    }),
    _admin: admin,
  };
}

const quoteOptions = {
  sleep: async () => {},
  fetcher: async (_k, symbol) => ({ date: "2026-11-28", price: symbol === "VWCE.DE" ? 165 : 4.9 }),
};

test("fecho atrasado depois de sincronização manual não duplica a compra nem mexe no saldo", async () => {
  const { closePreviousMonthAndOpenCurrent } = require("./dca-monthly");
  const d = (s) => new Date(s);
  const db = fakeFirestore({
    "dca_settings/shares": { vwce: 16.042823, aggh: 184.32, updatedAt: d("2026-12-03T19:50:55Z"),
      vwceUpdatedAt: d("2026-12-03T19:50:37Z"), agghUpdatedAt: d("2026-12-03T19:50:55Z") },
    "dca_settings/automation": { enabled: true, effectiveFrom: "2026-10", vwceAmountCents: 15000, agghAmountCents: 5000,
      annualInterestRate: 0.02, timezone: "Europe/Lisbon", day: 1, time: "01:10" },
    "dca_juro/current": { saldo: 754.24, periodOpeningBalance: 800.2, lastClosedMonth: "2026-10" },
    "dca_monthly_closures/2026-11": { status: "failed", failureCode: "quote_unavailable", month: "2026-11", currentMonth: "2026-12" },
    "dca/2026-11": { id: "2026-11", y: 2026, m: 11 },
    "dca_juro_movements/a": { type: "manual_correction", amount: 202.8, effectiveAt: d("2026-11-01T16:06:32Z") },
    "dca_juro_movements/b": { type: "interest_correction", amount: -0.5, effectiveAt: d("2026-12-03T19:46:58Z") },
    "dca_juro_movements/c": { type: "manual_correction", amount: -398.6, effectiveAt: d("2026-12-03T19:51:47Z") },
    "dca_juro_movements/e": { type: "manual_correction", amount: 149.76, effectiveAt: d("2026-12-03T19:54:07Z") },
  });
  const result = await closePreviousMonthAndOpenCurrent({
    firestore: db, apiKey: "k", runDate: d("2026-12-04T01:10:00Z"), quoteOptions,
  });
  assert.equal(result.manualSync, true);
  const shares = db.store.get("dca_settings/shares");
  assert.equal(shares.vwce, 16.042823, "unidades sincronizadas à mão ficam iguais");
  assert.equal(shares.aggh, 184.32);
  const juro = db.store.get("dca_juro/current");
  assert.equal(juro.saldo, 754.24, "saldo sincronizado à mão fica igual");
  assert.equal(juro.periodOpeningBalance, 754.24);
  assert.equal(juro.lastClosedMonth, "2026-11");
  assert.equal(juro.lastMonthlyInterest, Math.round(1003 * 0.02 * 30 / 365 * 100) / 100);
  const closure = db.store.get("dca_monthly_closures/2026-11");
  assert.equal(closure.status, "complete");
  assert.equal(closure.failureCode, undefined);
  assert.equal(closure.purchaseSource, "manual_sync");
  assert.deepEqual(closure.sharesAfterPurchase, { vwce: 16.042823, aggh: 184.32 });
  const month = db.store.get("dca/2026-11");
  assert.equal(month.snapshot_status, "closed");
  assert.equal(month.vwce_shares, Math.round((16.042823 - 150 / 165) * 1e8) / 1e8);
  assert.equal(db.store.get("dca_juro_movements/c").includedInOpeningBalance, true,
    "correções já refletidas não voltam a contar no juro de dezembro");
});

test("fecho no dia 1 sem alterações manuais aplica a compra normalmente", async () => {
  const { closePreviousMonthAndOpenCurrent } = require("./dca-monthly");
  const db = fakeFirestore({
    "dca_settings/shares": { vwce: 10, aggh: 100, updatedAt: new Date("2026-11-01T01:10:00Z") },
    "dca_juro/current": { saldo: 600, periodOpeningBalance: 600 },
  });
  const result = await closePreviousMonthAndOpenCurrent({
    firestore: db, apiKey: "k", runDate: new Date("2026-12-01T01:10:00Z"), quoteOptions,
  });
  assert.equal(result.manualSync, false);
  const shares = db.store.get("dca_settings/shares");
  assert.equal(shares.vwce, Math.round((10 + 150 / 165) * 1e8) / 1e8);
  assert.equal(shares.aggh, Math.round((100 + 50 / 4.9) * 1e8) / 1e8);
  const interest = Math.round(600 * 0.02 * 30 / 365 * 100) / 100;
  assert.equal(db.store.get("dca_juro/current").saldo, Math.round((600 + interest - 200) * 100) / 100);
});
