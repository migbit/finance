const assert = require('node:assert/strict');
const test = require('node:test');
const {
  FILIPA_UID,
  INVESTMENTS_RELEASE_AT_MS,
  authorizeInvestmentRequest,
  getInvestmentAccess
} = require('./investment-access');

test('a Filipa não acede a investimentos antes da data', () => {
  assert.equal(getInvestmentAccess(FILIPA_UID, INVESTMENTS_RELEASE_AT_MS - 1), 'none');
});

test('a Filipa recebe acesso de leitura na data definida', () => {
  assert.equal(new Date(INVESTMENTS_RELEASE_AT_MS).toISOString(), '2028-12-21T00:00:00.000Z');
  assert.equal(getInvestmentAccess(FILIPA_UID, INVESTMENTS_RELEASE_AT_MS), 'read');
});

test('os endpoints de investimento bloqueiam as duas filhas antes e depois da data', async () => {
  const { FRANCISCA_UID, LEONOR_UID } = await import('../../js/access-control.js');
  const request = { get: () => 'Bearer token-valido' };
  for (const uid of [FRANCISCA_UID, LEONOR_UID]) {
    const firebaseAuth = { verifyIdToken: async () => ({ uid }) };
    for (const now of [INVESTMENTS_RELEASE_AT_MS - 1, INVESTMENTS_RELEASE_AT_MS]) {
      const result = await authorizeInvestmentRequest(request, firebaseAuth, now);
      assert.deepEqual(result, { allowed: false, status: 403, access: 'none', uid });
    }
  }
});

test('os restantes utilizadores autenticados mantêm acesso', () => {
  assert.equal(getInvestmentAccess('outro-uid', 0), 'write');
});

test('o endpoint rejeita pedidos sem token', async () => {
  const request = { get: () => '' };
  const result = await authorizeInvestmentRequest(request, { verifyIdToken: async () => ({ uid: 'x' }) });
  assert.deepEqual(result, { allowed: false, status: 401, access: 'none' });
});

test('o endpoint aplica a data depois de validar o token', async () => {
  const request = { get: () => 'Bearer token-valido' };
  const firebaseAuth = { verifyIdToken: async () => ({ uid: FILIPA_UID }) };
  const before = await authorizeInvestmentRequest(request, firebaseAuth, INVESTMENTS_RELEASE_AT_MS - 1);
  const released = await authorizeInvestmentRequest(request, firebaseAuth, INVESTMENTS_RELEASE_AT_MS);
  assert.equal(before.status, 403);
  assert.equal(released.access, 'read');
  assert.equal(released.allowed, true);
});
