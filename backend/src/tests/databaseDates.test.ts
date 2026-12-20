import { sql } from 'kysely';

/**
 * A `date` column is a calendar day, not a moment. node-postgres reads it as midnight in the
 * machine's own timezone, so on a machine ahead of UTC a billing period that starts on 1 December
 * came back as 30 November, and reserved money was released from the wrong month.
 */
describe('date columns', () => {
  const originalZone = process.env['TZ'];

  afterEach(() => {
    if (originalZone === undefined) delete process.env['TZ'];
    else process.env['TZ'] = originalZone;
  });

  afterAll(async () => {
    const { closeDb } = await import('../database/index.js');
    await closeDb();
  });

  it.each(['Asia/Bangkok', 'America/Los_Angeles', 'UTC'])('keep their day on a machine in %s', async (zone) => {
    process.env['TZ'] = zone;
    const { db } = await import('../database/index.js');

    const result = await sql<{ day: Date; none: Date | null }>`
      SELECT '2026-12-01'::date AS day, NULL::date AS none
    `.execute(db);

    expect(result.rows[0]?.day.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(result.rows[0]?.none).toBeNull();
  });
});
