import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';

// Both upload routes capture their limits when the app imports them.
process.env['MAX_UPLOAD_BYTES'] = '1024';
const { config } = await import('../config/unifiedConfig.js');
const { db, closeDb } = await import('../database/index.js');
const { createApp } = await import('../app.js');
const { errorHandler } = await import('../middleware/errorHandler.js');
const app = createApp();
const email = `unreadable-${randomUUID()}@stewra.invalid`;
let authorization: string;

beforeAll(async () => {
  const user = await db
    .insertInto('users')
    .values({
      email,
      display_name: 'Upload Test',
      password_hash: await bcrypt.hash(randomUUID(), 10),
      role: 'user',
      email_verified: true,
    })
    .returning('id')
    .executeTakeFirstOrThrow();
  authorization = `Bearer ${jwt.sign({ sub: user.id, type: 'access' }, config.auth.jwtSecret, {
    expiresIn: 3600,
  })}`;
});

afterAll(async () => {
  try {
    await db.deleteFrom('users').where('email', '=', email).execute();
  } finally {
    await closeDb();
  }
});

describe.each([
  { path: '/messages/voice', field: 'audio' },
  { path: '/users/me/avatar', field: 'avatar' },
])('POST $path', ({ path, field }) => {
  it('identifies the oversized file', async () => {
    await request(app)
      .post(path)
      .set('Authorization', authorization)
      .attach(field, Buffer.alloc(1025), 'large.bin')
      .expect(413, {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'File too large',
          details: [{ field, message: 'LIMIT_FILE_SIZE' }],
        },
      });
  });

  it('names the unexpected field', async () => {
    await request(app)
      .post(path)
      .set('Authorization', authorization)
      .attach('other', Buffer.alloc(1), 'small.bin')
      .expect(400, {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Unexpected file field',
          details: [{ field: 'other', message: 'LIMIT_UNEXPECTED_FILE' }],
        },
      });
  });

  it('uses file when the file count limit has no field name', async () => {
    await request(app)
      .post(path)
      .set('Authorization', authorization)
      .attach(field, Buffer.alloc(1), 'first.bin')
      .attach(field, Buffer.alloc(1), 'second.bin')
      .expect(400, {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Too many files',
          details: [{ field: 'file', message: 'LIMIT_FILE_COUNT' }],
        },
      });
  });
});

it('rejects malformed login JSON without echoing the input', async () => {
  const response = await request(app)
    .post('/auth/login')
    .type('json')
    .send('{"password":private-text}')
    .expect(400, {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid request body', details: [] },
    });
  expect(response.text).not.toContain('private-text');
});

it.each(['/auth/login', '/webhooks/whatsapp'])('rejects bodies over 1 MB at %s', async (path) => {
  await request(app)
    .post(path)
    .send({ data: 'x'.repeat(1024 * 1024) })
    .expect(413, {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Request body too large', details: [] },
    });
});

it('rejects an unsupported charset without echoing it', async () => {
  await request(app)
    .post('/auth/login')
    .set('Content-Type', 'application/json; charset=iso-8859-1')
    .send('{}')
    .expect(415, {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Unsupported media type', details: [] },
    });
});

it.each([{}, { status: 400 }, { status: 400, expose: false }, { status: 500, expose: true }])(
  'keeps unexpected errors private with properties %j',
  async (properties) => {
    const server = express();
    server.get('/', () => {
      throw Object.assign(new Error('Internal failure'), properties);
    });
    server.use(errorHandler);
    await request(server).get('/').expect(500, {
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Something went wrong', details: [] },
    });
  },
);
