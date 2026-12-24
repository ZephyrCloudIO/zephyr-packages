import { afterAll, beforeAll, beforeEach, describe, expect, it, rs } from '@rstest/core';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const emptyHome = rs.hoisted(() => {
  const fs = process.getBuiltinModule('node:fs');
  const os = process.getBuiltinModule('node:os');
  const path = process.getBuiltinModule('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ze-tag-cmd-home-'));
  process.env['HOME'] = home;
  process.env['USERPROFILE'] = home;
  return home;
});

import { rmSync } from 'node:fs';
import { createFailureDocument } from '../lib/failure-document';
import { deleteTagCommand, ensureTagCommand } from './tag';

const CI_TOKEN = 'dummy-ci-token-for-tag-tests';
const ACCESS_TOKEN = [
  { alg: 'none', typ: 'JWT' },
  { sub: 'ci-actor', exp: Math.floor(Date.now() / 1000) + 3600 },
]
  .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
  .concat('signature')
  .join('.');
const APP_UID = 'host.example-repo.example-org';
const NAME = 'eph-pr-42';
const TAG_PATH = `/v2/application/example-org/example-repo/host/ci-preview-tags/${NAME}`;
const TAG_ID = '3f7c1e2a-9b4d-4e8a-bc21-5d6f7a8b9c0d';
const OTHER_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const BRANCH = 'feat/Example_Branch';
const TAG_URL = 'https://host-example-repo-example-org-eph-pr-42.example.test';

interface RecordedRequest {
  method: string;
  path: string;
  authorization: string | undefined;
  contentType: string | undefined;
  body: unknown;
}

const state = {
  requests: [] as RecordedRequest[],
  exchanges: [] as RecordedRequest[],
  status: 200,
  body: undefined as unknown,
};

function reply(status: number, body: unknown): void {
  state.status = status;
  state.body = body;
}

describe('ze-cli tag', () => {
  const saved = { ...process.env };
  let server: Server;

  beforeAll(async () => {
    server = createServer(async (request, response) => {
      let text = '';
      for await (const chunk of request) text += String(chunk);
      const recorded = {
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization,
        contentType: request.headers['content-type'],
        body: text ? JSON.parse(text) : undefined,
      };
      if (recorded.path === '/ci-token-exchange') {
        state.exchanges.push(recorded);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ access_token: ACCESS_TOKEN }));
        return;
      }
      state.requests.push(recorded);
      response.writeHead(state.status, { 'content-type': 'application/json' });
      response.end(
        typeof state.body === 'string' ? state.body : JSON.stringify(state.body)
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const key of Object.keys(process.env)) {
      if (/^(GITHUB_|GITLAB_|CI_|EAS_)/.test(key)) delete process.env[key];
    }
    delete process.env['ZE_SERVER_TOKEN'];
    Object.assign(process.env, {
      ZE_API: origin,
      ZE_API_GATE: origin,
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: 'example-ci-bot',
      GITHUB_ACTOR_ID: '4242',
    });
  });

  beforeEach(() => {
    process.env['ZE_CI_TOKEN'] = CI_TOKEN;
    delete process.env['ZE_SECRET_TOKEN'];
    state.requests = [];
    reply(200, undefined);
  });

  afterAll(async () => {
    process.env = saved;
    await new Promise((resolve) => server.close(resolve));
    rmSync(emptyHome, { recursive: true, force: true });
  });

  const identity = { name: NAME, applicationUid: APP_UID, branch: BRANCH };
  const failureOf = async (promise: Promise<unknown>) =>
    createFailureDocument(await promise.catch((caught: unknown) => caught));

  describe('ensure', () => {
    const ensured = { id: TAG_ID, name: NAME, url: TAG_URL, created: true };

    it('PUTs the raw branch with the access token exchanged from ZE_CI_TOKEN', async () => {
      reply(200, { value: { ...ensured, locked: false } });
      const result = await ensureTagCommand(identity);
      expect(JSON.stringify(result)).toBe(
        JSON.stringify({ id: TAG_ID, name: NAME, url: TAG_URL, created: true })
      );
      expect(state.requests).toEqual([
        {
          method: 'PUT',
          path: TAG_PATH,
          authorization: `Bearer ${ACCESS_TOKEN}`,
          contentType: 'application/json',
          body: { branch: BRANCH },
        },
      ]);
      expect(state.exchanges[0]).toMatchObject({
        method: 'POST',
        authorization: `Bearer ${CI_TOKEN}`,
      });
    });

    it('reports an existing tag as not created', async () => {
      reply(200, { value: { ...ensured, created: false } });
      await expect(ensureTagCommand(identity)).resolves.toEqual({
        ...ensured,
        created: false,
      });
    });

    it.each([
      ['a non-JSON body', '<html>ok</html>'],
      ['no value', {}],
      ['a null value', { value: null }],
      ['no id', { value: { ...ensured, id: undefined } }],
      ['an id that is not a UUID', { value: { ...ensured, id: 'latest' } }],
      ['another tag name', { value: { ...ensured, name: 'eph-pr-43' } }],
      ['an http url', { value: { ...ensured, url: TAG_URL.replace('https', 'http') } }],
      ['a url with a path', { value: { ...ensured, url: `${TAG_URL}/page` } }],
      ['a url with a trailing slash', { value: { ...ensured, url: `${TAG_URL}/` } }],
      ['a wildcard url', { value: { ...ensured, url: 'https://*.example.test' } }],
      ['a nonstandard port', { value: { ...ensured, url: `${TAG_URL}:8443` } }],
      ['no url', { value: { ...ensured, url: undefined } }],
      ['a created flag that is not a boolean', { value: { ...ensured, created: 'yes' } }],
    ])('rejects a response with %s', async (_, body) => {
      reply(200, body);
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error).toMatchObject({ code: 'ZE40035' });
      expect(document.error.message).toContain('not a CI preview tag result');
    });

    it('fails with the reason Zephyr gives when the tag has other rules', async () => {
      reply(409, {
        code: 'TAG_CONFLICT',
        message: 'Tag eph-pr-42 exists with other rules',
      });
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error).toMatchObject({ code: 'ZE40035' });
      expect(document.error.message).toContain('Tag eph-pr-42 exists with other rules');
      expect(state.requests).toHaveLength(1);
    });

    it('explains that a 404 can mean the API lacks CI preview tags', async () => {
      reply(404, { message: 'Not Found' });
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error.message).toContain('does not support CI preview tags yet');
    });

    it.each([
      [401, 'auth'],
      [403, 'forbidden'],
      [503, 'unreachable'],
      [429, 'unreachable'],
    ])('reports HTTP %i as %s without either token', async (status, kind) => {
      reply(status, { message: 'denied for this principal' });
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error.kind).toBe(kind);
      expect(JSON.stringify(document)).not.toContain(CI_TOKEN);
      expect(JSON.stringify(document)).not.toContain(ACCESS_TOKEN);
    });

    it.each([401, 403])(
      'refreshes only a rejected credential after HTTP %i',
      async (status) => {
        reply(status, { message: 'Access denied' });
        const failure = await failureOf(deleteTagCommand({ ...identity, id: TAG_ID }));
        expect(failure.error.kind).toBe(status === 401 ? 'auth' : 'forbidden');
        expect(state.requests).toHaveLength(1);
        const exchanges = state.exchanges.length;
        reply(200, { value: ensured });
        await expect(ensureTagCommand(identity)).resolves.toEqual(ensured);
        expect(state.exchanges).toHaveLength(exchanges + (status === 401 ? 1 : 0));
      }
    );

    it('reports a timeout after receiving headers as unreachable', async () => {
      const read = Response.prototype.text;
      const body = rs
        .spyOn(Response.prototype, 'text')
        .mockImplementation(function (this: Response) {
          if (this.url.endsWith(TAG_PATH)) {
            return Promise.reject(new DOMException('Body timed out', 'TimeoutError'));
          }
          return read.call(this);
        });
      try {
        reply(200, { value: ensured });
        const document = await failureOf(ensureTagCommand(identity));
        expect(document.error.kind).toBe('unreachable');
        expect(state.requests).toHaveLength(1);
      } finally {
        body.mockRestore();
      }
    });

    it('requires ZE_CI_TOKEN and sends nothing without it', async () => {
      delete process.env['ZE_CI_TOKEN'];
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error.message).toContain('only with ZE_CI_TOKEN');
      expect(state.requests).toEqual([]);
    });

    it('refuses ZE_SECRET_TOKEN rather than sending another credential', async () => {
      process.env['ZE_SECRET_TOKEN'] = 'dummy-secret-token-for-tag-tests';
      const document = await failureOf(ensureTagCommand(identity));
      expect(document.error.message).toContain('Unset ZE_SECRET_TOKEN');
      expect(state.requests).toEqual([]);
    });
  });

  describe('delete', () => {
    const options = { ...identity, id: TAG_ID };

    it('DELETEs with the branch and id so Zephyr checks the identity', async () => {
      reply(200, { value: { id: TAG_ID, name: NAME, deleted: true } });
      const result = await deleteTagCommand(options);
      expect(JSON.stringify(result)).toBe(
        JSON.stringify({ id: TAG_ID, name: NAME, deleted: true })
      );
      expect(state.requests).toEqual([
        {
          method: 'DELETE',
          path: TAG_PATH,
          authorization: `Bearer ${ACCESS_TOKEN}`,
          contentType: 'application/json',
          body: { branch: BRANCH, id: TAG_ID },
        },
      ]);
    });

    it('succeeds without deleting when the tag is already gone', async () => {
      reply(200, { value: { id: TAG_ID, name: NAME, deleted: false } });
      await expect(deleteTagCommand(options)).resolves.toEqual({
        id: TAG_ID,
        name: NAME,
        deleted: false,
      });
    });

    it.each([
      'Tag eph-pr-42 has another id',
      'Tag eph-pr-42 is locked',
      'Environments follow tag eph-pr-42',
    ])('fails when Zephyr refuses with 409: %s', async (message) => {
      reply(409, { message });
      const document = await failureOf(deleteTagCommand(options));
      expect(document.error).toMatchObject({ code: 'ZE40035' });
      expect(document.error.message).toContain(message);
    });

    it.each([
      ['another id', { id: OTHER_ID, name: NAME, deleted: true }],
      ['another name', { id: TAG_ID, name: 'eph-pr-43', deleted: true }],
      ['a deleted flag that is not a boolean', { id: TAG_ID, name: NAME }],
    ])('rejects a response with %s', async (_, value) => {
      reply(200, { value });
      await expect(deleteTagCommand(options)).rejects.toThrow(
        'not a CI preview tag result'
      );
    });

    it('reports a denial as forbidden', async () => {
      reply(403, { message: 'Only CI tokens can delete CI preview tags' });
      const document = await failureOf(deleteTagCommand(options));
      expect(document.error.kind).toBe('forbidden');
      expect(document.error.message).toContain('Only CI tokens');
    });
  });
});
