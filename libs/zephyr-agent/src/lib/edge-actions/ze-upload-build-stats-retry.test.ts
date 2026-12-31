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

  it.each([500, 409, 'lost response'])(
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

      await expect(zeUploadBuildStats(input)).rejects.toMatchObject({ code: 'ZE20017' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1].headers['Idempotency-Key']).toMatch(/^[a-f0-9]{64}$/);
      expect(current).toBe('B');
    }
  );
});
