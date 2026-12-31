import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { ZephyrBuildStats } from 'zephyr-edge-contract';
import { zeUploadBuildStats } from './ze-upload-build-stats';

const send = rs.hoisted(() => rs.fn());
rs.mock('axios', () => ({ default: { create: () => send } }));
rs.mock('../node-persist/token', () => ({ getToken: async () => 'test-token' }));
rs.mock('../logging', () => ({ ze_log: { upload: rs.fn(), error: rs.fn() } }));
rs.mock('../logging/debug', () => ({ ze_log: { http: rs.fn() } }));
rs.mock('../logging/ze-log-event', () => ({ logFn: rs.fn() }));

describe('build registration across the HTTP retry boundary', () => {
  beforeEach(() => send.mockReset());

  it.each([500, 504, 409, 'lost response'])(
    'does not register an older build again after %s',
    async (outcome) => {
      const input = {
        id: 'app.project.org',
        app: { buildId: 'A', name: 'app' },
        edge: { versionUrl: 'https://a.edge.test' },
      } as unknown as ZephyrBuildStats;
      let current = '';
      send
        .mockImplementationOnce(async () => {
          // The API already committed A. B became current before A received its response.
          current = 'B';
          if (typeof outcome === 'string')
            throw Object.assign(new Error('lost'), { code: 'ECONNRESET' });
          return { status: outcome, headers: {}, data: { status: 'error' } };
        })
        .mockImplementation(async () => {
          current = 'A';
          return { status: 200, headers: {}, data: { status: 'ok' } };
        });

      const failure = await zeUploadBuildStats(input).catch((error) => error);
      expect(failure).toMatchObject({ code: 'ZE20040', reason: 'ZE20040' });
      expect(failure.message).toContain('Check the original build');
      expect(failure.message).toContain(outcome === 409 ? 'conflict' : 'unconfirmed');
      expect(failure.message).not.toMatch(/try again|edge.test/i);
      expect(failure.data.httpStatus).toBe(
        typeof outcome === 'number' ? outcome : undefined
      );
      expect(failure.data.publicationAttemptId).toBeUndefined();
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1].headers['Idempotency-Key']).toMatch(/^[a-f0-9]{64}$/);
      expect(current).toBe('B');
    }
  );

  it.each([200, 202])(
    'treats interrupted HTTP %i responses as unconfirmed',
    async (status) => {
      const input = {
        id: 'app.project.org',
        app: { buildId: 'A' },
        edge: {},
      } as unknown as ZephyrBuildStats;
      send.mockRejectedValueOnce({ code: 'ERR_BAD_RESPONSE', response: { status } });
      const failure = await zeUploadBuildStats(input).catch((error) => error);
      expect(failure).toMatchObject({ code: 'ZE20040', data: { httpStatus: status } });
      expect(failure.message).not.toContain('try again later');
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['{"status":', { status: 'ok', targets: [false] }])(
    'withholds malformed acknowledgements %#',
    async (data) => {
      const input = {
        id: 'app.project.org',
        app: { buildId: 'A' },
        edge: {},
      } as unknown as ZephyrBuildStats;
      send.mockResolvedValueOnce({ status: 200, headers: {}, data });
      await expect(zeUploadBuildStats(input)).rejects.toMatchObject({
        code: 'ZE20040',
        data: { httpStatus: 200 },
      });
      expect(send).toHaveBeenCalledTimes(1);
    }
  );

  it.each([409, 504])(
    'keeps a validated original attempt for HTTP %i',
    async (status) => {
      const publicationAttemptId = '0190a1b2-0000-7000-8000-000000000003';
      send.mockResolvedValueOnce({
        status,
        headers: {},
        data: { publicationAttemptId, detail: 'do not echo' },
      });
      const input = {
        id: 'app.project.org',
        app: { buildId: 'A' },
        edge: {},
      } as unknown as ZephyrBuildStats;
      const failure = await zeUploadBuildStats(input).catch((error) => error);
      expect(failure.data).toEqual({ httpStatus: status, publicationAttemptId });
      expect(failure.message).toContain(publicationAttemptId);
      expect(failure.message).not.toContain('do not echo');
      expect(send).toHaveBeenCalledTimes(1);
    }
  );
});
