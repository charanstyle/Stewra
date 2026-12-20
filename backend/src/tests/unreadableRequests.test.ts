import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import * as Sentry from '@sentry/node';
import multer from 'multer';
import { transports } from 'winston';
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
const { logger } = await import('../utils/logger.js');
const { organizationRepository } = await import('../tenancy/repositories/organizationRepository.js');
const { default: messages } = await import('../routes/messages.js');
const app = createApp();
const email = `unreadable-${randomUUID()}@stewra.invalid`;
let authorization: string;
let orgId: string;
const reports: Sentry.Event[] = [];
let expectedReports = 0;
const lines: string[] = [];
const stream = new PassThrough();
stream.on('data', (chunk: Buffer) => lines.push(chunk.toString()));
const transport = new transports.Stream({ stream, level: 'warn' });

beforeEach(() => {
  lines.length = 0;
  reports.length = 0;
  expectedReports = 0;
});

afterEach(async () => {
  expect(await Sentry.flush(3000)).toBe(true);
  expect(reports).toHaveLength(expectedReports);
});

beforeAll(async () => {
  Sentry.init({
    dsn: 'https://test@sentry.invalid/1',
    defaultIntegrations: false,
    sendClientReports: false,
    beforeSend(event) {
      reports.push(event);
      return null;
    },
  });
  logger.add(transport);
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
  const { org } = await organizationRepository.create({
    kind: 'business',
    name: 'Upload Test',
    slug: `upload-${randomUUID().slice(0, 8)}`,
    createdBy: user.id,
  });
  orgId = org.id;
  authorization = `Bearer ${jwt.sign({ sub: user.id, type: 'access' }, config.auth.jwtSecret, {
    expiresIn: 3600,
  })}`;
});

afterAll(async () => {
  logger.remove(transport);
  stream.end();
  await Sentry.close(3000);
  try {
    if (orgId) {
      await db.deleteFrom('org_members').where('org_id', '=', orgId).execute();
      await db.deleteFrom('organizations').where('id', '=', orgId).execute();
    }
    await db.deleteFrom('users').where('email', '=', email).execute();
  } finally {
    await closeDb();
  }
});

function partialUpload(field: string): string {
  return `--part\r\nContent-Disposition: form-data; name="${field}"; filename="test.csv"\r\n\r\nprivate-data`;
}

describe.each([
  { path: () => '/messages/voice', field: 'audio' },
  { path: () => '/users/me/avatar', field: 'avatar' },
  { path: () => `/orgs/${orgId}/contacts/import`, field: 'file' },
])('unreadable $field upload', ({ path, field }) => {
  it.each(['multipart/form-data', 'multipart/form-data; boundary=part'])(
    'rejects incomplete input with %s',
    async (contentType) => {
      await request(app)
        .post(path())
        .set('Authorization', authorization)
        .set('Content-Type', contentType)
        .send(partialUpload(field))
        .expect(400, {
          success: false,
          error: { code: 'VALIDATION_ERROR', message: 'That upload could not be read', details: [] },
        });
    },
  );
});

it('handles a disconnect during voice upload and serves the next request', async () => {
  const host = express();
  const events = new EventEmitter();
  host.use((req, _res, next) => {
    // Multer resumes the stream after authentication. Do not consume its bytes early.
    req.once('resume', () => req.once('data', () => events.emit('reading')));
    next();
  });
  host.use('/messages', messages);
  host.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    errorHandler(err, req, res, next);
    events.emit('handled', res.statusCode);
  });
  const server = host.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
    const socket = connect(address.port, address.address);
    try {
      await once(socket, 'connect');
      socket.write(
        [
          'POST /messages/voice HTTP/1.1',
          `Host: ${address.address}`,
          `Authorization: ${authorization}`,
          'Content-Length: 1000',
          'Content-Type: multipart/form-data; boundary=part',
          '',
          partialUpload('audio'),
        ].join('\r\n'),
      );
      await once(events, 'reading', { signal: AbortSignal.timeout(10000) });
    } finally {
      socket.destroy();
    }
    expect(await once(events, 'handled', { signal: AbortSignal.timeout(10000) })).toEqual([400]);
    await request(server).get('/messages').expect(401);
  } finally {
    await server[Symbol.asyncDispose]();
  }
});

it('rejects an undecodable route parameter without reflecting it', async () => {
  await request(app).get('/messages/%E0%A4%A').expect(400, {
    success: false,
    error: { code: 'VALIDATION_ERROR', message: 'Invalid URL parameter', details: [] },
  });
});

it('reports a destroyed storage stream as an internal error', async () => {
  expectedReports = 1;
  const server = express();
  server.get('/', () => {
    // The installed Multer supports this code ahead of its DefinitelyTyped definitions.
    throw Reflect.construct(multer.MulterError, ['STREAM_DESTROYED']);
  });
  server.use(errorHandler);
  await request(server).get('/').expect(500);
});

describe.each([
  { path: '/messages/voice', field: 'audio' },
  { path: '/users/me/avatar', field: 'avatar' },
])('POST $path', ({ path, field }) => {
  it('identifies the oversized file', async () => {
    await request(app)
      .post(`${path}?private-query`)
      .set('Authorization', authorization)
      .attach(field, Buffer.alloc(1025), 'private-file.bin')
      .expect(413, {
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'File too large',
          details: [{ field, message: 'LIMIT_FILE_SIZE' }],
        },
      });
    expectWarning(path, 413, 'LIMIT_FILE_SIZE');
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

function expectWarning(path: string, status: number, type: string): void {
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines.join(''))).toMatchObject({ level: 'warn', method: 'POST', path, status, type });
  expect(lines.join('')).not.toMatch(/private-|Bearer|File too large|Unexpected token/);
}

it('rejects malformed login JSON without echoing the input', async () => {
  const response = await request(app)
    .post('/auth/login?private-query')
    .set('X-Test', 'private-header')
    .type('json')
    .send('{"password":private-text}')
    .expect(400, {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Invalid request body', details: [] },
    });
  expect(response.text).not.toContain('private-text');
  expectWarning('/auth/login', 400, 'entity.parse.failed');
});

it.each([
  { path: '/auth/login', limitMB: 1 },
  { path: '/webhooks/whatsapp', limitMB: 1 },
  { path: '/webhooks/meta', limitMB: 4 },
  { path: '/webhooks/payments', limitMB: 1 },
  { path: '/webhooks/stores/apple', limitMB: 1 },
  { path: '/webhooks/telnyx', limitMB: 1 },
])('rejects bodies over $limitMB MB at $path', async ({ path, limitMB }) => {
  await request(app)
    .post(`${path}?private-query`)
    .send({ data: 'private-body' + 'x'.repeat(limitMB * 1024 * 1024) })
    .expect(413, {
      success: false,
      error: { code: 'VALIDATION_ERROR', message: 'Request body too large', details: [] },
    });
  expectWarning(path, 413, 'entity.too.large');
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
    expectedReports = 1;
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
