import { randomUUID } from 'node:crypto';
import { encryptField } from '../control-plane/vault/fieldCrypto.js';
import { closeDb, db } from '../database/index.js';
import { MoneyAccountRepository, MoneyTransactionRepository } from '../repositories/moneyStore.js';

describe('money transaction calendar days', () => {
  const originalZone = process.env['TZ'];
  const transactions = new MoneyTransactionRepository();
  let userId: string | undefined;
  let connectionId: string;

  beforeAll(async () => {
    const user = await db.insertInto('users').values({
      email: `money-dates-${randomUUID()}@stewra.invalid`,
      display_name: 'Money Dates',
      password_hash: randomUUID(),
      role: 'user',
      email_verified: true,
    }).returning('id').executeTakeFirstOrThrow();
    userId = user.id;
    const connection = await db.insertInto('connections').values({
      user_id: userId, provider: 'plaid', vault_ref: randomUUID(), status: 'active',
    }).returning('id').executeTakeFirstOrThrow();
    connectionId = connection.id;
    const account = await new MoneyAccountRepository().upsert({
      userId, connectionId, plaidAccountId: randomUUID(), name: 'Checking',
      accountType: 'depository', accountSubtype: 'checking', mask: '1234',
      isoCurrencyCode: 'USD', availableMicros: null, currentMicros: null, balanceAsOf: new Date(),
    });
    for (const postedAt of ['2026-11-30', '2026-12-01']) {
      await transactions.upsert({
        userId, connectionId, accountId: account.id, plaidTransactionId: `txn-${postedAt}`,
        merchantCiphertext: encryptField('Grocer'), category: 'FOOD_AND_DRINK',
        amountMicros: 1000000n, isoCurrencyCode: 'USD', pending: false, postedAt,
      });
    }
  });

  afterEach(() => {
    if (originalZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = originalZone;
  });

  afterAll(async () => {
    try {
      // Deleting the user cascades through connections, accounts and transactions.
      if (userId !== undefined) await db.deleteFrom('users').where('id', '=', userId).execute();
    } finally {
      await closeDb();
    }
  });

  describe.each(['America/Los_Angeles', 'Asia/Bangkok', 'UTC'])('%s', (zone) => {
    beforeEach(() => {
      process.env['TZ'] = zone;
    });

    it('reads back the original posting day', async () => {
      const rows = await transactions.listSince(connectionId, '2026-11-29');
      expect(rows.map((row) => row.postedAt)).toEqual(['2026-11-30', '2026-12-01']);
    });

    it('includes the first day of the window and excludes the preceding day', async () => {
      const rows = await transactions.listSince(connectionId, '2026-12-01');
      expect(rows.map((row) => row.plaidTransactionId)).toEqual(['txn-2026-12-01']);
    });
  });
});
