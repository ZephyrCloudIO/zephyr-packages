import { beforeEach, describe, expect, it, rs } from '@rstest/core';
// Error types are used by mocks
import '../errors';
import { makeHttpRequest, makeRequest, parseUrl } from './http-request';

const mocks = rs.hoisted(() => ({
  fetchWithRetries: rs.fn(),
  cleanTokens: rs.fn(),
  httpLog: rs.fn(),
}));

rs.mock('./fetch-with-retries', () => ({
  fetchWithRetries: mocks.fetchWithRetries,
}));
rs.mock('../node-persist/token', () => ({ cleanTokens: mocks.cleanTokens }));
rs.mock('../logging/debug', () => ({
  ze_log: {
    error: rs.fn(),
    http: mocks.httpLog,
  },
}));
rs.mock('../logging', () => ({ ze_log: { error: rs.fn() } }));
rs.mock('../logging/ze-log-event', () => ({ logFn: rs.fn() }));
rs.mock('zephyr-edge-contract', () => ({
  safe_json_parse: rs.fn((str) => {
    try {
      return JSON.parse(str);
    } catch {
      return null;
    }
  }),
  formatString: rs.fn((message: string, values: Record<string, unknown>) =>
    message.replace(/\{\{\s*(\w+)\s*\}\}/g, (_match: string, key: string) =>
      String(values[key])
    )
  ),
  stripAnsi: rs.fn((value: string) => value),
  ze_api_gateway: { logs: '/logs' },
  ZE_API_ENDPOINT_HOST: rs.fn(() => 'api.zephyr.com'),
  ZE_IS_PREVIEW: rs.fn(() => false),
  ZEPHYR_API_ENDPOINT: rs.fn(() => 'https://api.zephyr.com'),
}));

describe('Pure HTTP Request Functions', () => {
  const mockFetchWithRetries = mocks.fetchWithRetries;
  const mockCleanTokens = mocks.cleanTokens;

  beforeEach(() => {
    rs.clearAllMocks();
  });

  describe('parseUrl', () => {
    it('should parse string URLs', () => {
      const url = parseUrl('https://api.example.com/endpoint');

      expect(url.href).toBe('https://api.example.com/endpoint');
      expect(url.host).toBe('api.example.com');
      expect(url.pathname).toBe('/endpoint');
    });

    it('should use URL objects directly', () => {
      const originalUrl = new URL('https://api.example.com/endpoint');
      const url = parseUrl(originalUrl);

      expect(url).toBe(originalUrl);
    });

    it('should build URLs from path, base and query', () => {
      const url = parseUrl({
        path: '/api/v1/endpoint',
        base: 'https://api.example.com',
        query: { param1: 'value1', param2: true, param3: 123 },
      });

      expect(url.href).toBe(
        'https://api.example.com/api/v1/endpoint?param1=value1&param2=true&param3=123'
      );
      expect(url.host).toBe('api.example.com');
      expect(url.pathname).toBe('/api/v1/endpoint');
      expect(url.searchParams.get('param1')).toBe('value1');
      expect(url.searchParams.get('param2')).toBe('true');
      expect(url.searchParams.get('param3')).toBe('123');
    });
  });

  describe('makeHttpRequest', () => {
    it('exposes 202 to callers that need to distinguish accepted from complete', async () => {
      const body = { status: 'pending' };
      mockFetchWithRetries.mockResolvedValueOnce(Response.json(body, { status: 202 }));
      const url = new URL('https://api.example.com/build-stats');
      await expect(makeHttpRequest(url, { includeStatus: true })).resolves.toEqual([
        true,
        null,
        body,
        202,
      ]);
      expect(mockFetchWithRetries.mock.calls[0][1]).not.toHaveProperty('includeStatus');
    });

    it('should handle successful JSON responses', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ success: true, data: { id: 123 } }),
        ok: true,
      } as Response);

      const url = new URL('https://api.example.com/endpoint');
      const [ok, error, data] = await makeHttpRequest<{
        success: boolean;
        data: { id: number };
      }>(url);

      expect(ok).toBe(true);
      expect(error).toBeNull();
      expect(data).toEqual({ success: true, data: { id: 123 } });
    });

    it('should handle 401 Unauthorized responses', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 401,
        text: async () => 'Unauthorized',
        ok: false,
      } as Response);

      const url = new URL('https://api.example.com/endpoint');
      const [ok, error] = await makeHttpRequest(url, {
        headers: { Authorization: 'Bearer rejected-token' },
        credentialToken: 'rejected-token',
        invalidateCredentialOn401: true,
      });

      expect(ok).toBe(false);
      expect(error).toBeInstanceOf(Error);
      expect(mockCleanTokens).toHaveBeenCalledWith('rejected-token');
    });

    it('keeps the credential when a non-authoritative endpoint answers 401', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 401,
        text: async () => 'Unauthorized',
        ok: false,
      } as Response);

      const [ok, error] = await makeHttpRequest(new URL('https://api.example.com/logs'), {
        headers: { Authorization: 'Bearer live-token' },
        credentialToken: 'live-token',
      });

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10018', reason: 'ZE10018' });
      expect(mockCleanTokens).not.toHaveBeenCalled();
    });

    it('preserves 401 classification when credential cleanup fails', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 401,
        text: async () => 'Unauthorized',
        ok: false,
      } as Response);
      mockCleanTokens.mockRejectedValueOnce(new Error('credential storage unavailable'));

      const [ok, error] = await makeHttpRequest(
        new URL('https://api.example.com/endpoint'),
        {
          headers: { Authorization: 'Bearer rejected-token' },
          credentialToken: 'rejected-token',
          invalidateCredentialOn401: true,
        }
      );

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10018', reason: 'ZE10018' });
      expect(mockCleanTokens).toHaveBeenCalledWith('rejected-token');
    });

    it('does not forward the declared credential as a fetch option', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => '{}',
        ok: true,
      } as Response);

      const url = new URL('https://api.example.com/endpoint');
      await makeHttpRequest(url, {
        credentialToken: 'secret-token',
        invalidateCredentialOn401: true,
      });

      const [, requestInit] = mockFetchWithRetries.mock.calls[0];
      expect(requestInit).not.toHaveProperty('credentialToken');
      expect(requestInit).not.toHaveProperty('invalidateCredentialOn401');
    });

    it('does not recursively clean tokens when a credential refresh gets a 401', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 401,
        text: async () => 'Unauthorized',
        ok: false,
      } as Response);

      const url = new URL('https://api.example.com/endpoint');
      const [ok, error] = await makeHttpRequest(url);

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10018', reason: 'ZE10018' });
      expect(mockCleanTokens).not.toHaveBeenCalled();
    });

    it('classifies a 403 response as forbidden access', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 403,
        text: async () => 'Forbidden',
        ok: false,
      } as Response);

      const [ok, error] = await makeHttpRequest(
        new URL('https://api.example.com/application-config')
      );

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10022', reason: 'ZE10022' });
      expect(mockCleanTokens).not.toHaveBeenCalled();
    });

    it('reports a 403 ENVIRONMENT_DENIED as ZE10038 with the environments', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 403,
        text: async () =>
          JSON.stringify({
            status: 'denied',
            code: 'ENVIRONMENT_DENIED',
            message: 'Deploy denied',
            environments: [
              {
                environment: {
                  id: '0190a1b2-0000-7000-8000-000000000010',
                  name: 'production',
                  type: 'production',
                },
                profile: {
                  id: '0190a1b2-0000-7000-8000-000000000020',
                  name: 'web / production',
                },
                requiredRole: 'member',
                reason: 'no_grant',
                contacts: [
                  { id: '0190a1b2-0000-7000-8000-000000000041', name: 'Ada Admin' },
                ],
                moreContacts: 0,
              },
            ],
          }),
        ok: false,
      } as Response);

      const [ok, error] = await makeHttpRequest(
        new URL('https://zeapi.example.com/build-stats')
      );

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10038' });
      expect((error as Error).message).toContain(
        'production  profile "web / production"  needs the Member role'
      );
      expect((error as Error).message).not.toContain('Ada Admin');
      expect(mockCleanTokens).not.toHaveBeenCalled();
    });

    it('reports a 403 ENVIRONMENT_DENIED with malformed environments as a denial', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 403,
        text: async () =>
          JSON.stringify({
            code: 'ENVIRONMENT_DENIED',
            message: 'Denied',
            environments: [null],
          }),
        ok: false,
      } as Response);

      const [ok, error] = await makeHttpRequest(
        new URL('https://zeapi.example.com/build-stats')
      );

      expect(ok).toBe(false);
      expect(error).toMatchObject({ code: 'ZE10038' });
    });

    it('should handle network errors', async () => {
      mockFetchWithRetries.mockRejectedValueOnce(new Error('Network error'));

      const url = new URL('https://api.example.com/endpoint');
      const [ok, error] = await makeHttpRequest(url);

      expect(ok).toBe(false);
      expect(error).toBeInstanceOf(Error);
      expect(error?.message).toBe('Network error');
    });

    it('recognizes the Not Implemented response body', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => ' Not Implemented\n',
        ok: true,
      } as Response);

      const [ok, error] = await makeHttpRequest(
        new URL('https://api.example.com/endpoint')
      );

      expect(ok).toBe(false);
      expect(error?.message).toContain('Not implemented yet');
    });

    it('does not fail a successful request when log metadata is circular', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ success: true }),
        ok: true,
      } as Response);
      const options: RequestInit & { circular?: unknown } = {};
      options.circular = options;

      const [ok, error, data] = await makeHttpRequest<{ success: boolean }>(
        new URL('https://api.example.com/endpoint'),
        options
      );

      expect(ok).toBe(true);
      expect(error).toBeNull();
      expect(data).toEqual({ success: true });
    });

    it('redacts URL, response, and header secrets in HTTP debug output', async () => {
      const signature = 'raw-http-signature';
      const token = 'raw-http-token';
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ access_token: token }),
        ok: true,
      } as Response);
      const url = new URL(`https://uploads.example/file?X-Amz-Signature=${signature}`);

      await makeHttpRequest(url, {
        headers: { Authorization: `Bearer ${token}` },
      });

      const message = mocks.httpLog.mock.calls[0]?.[0] as string;
      expect(message).toContain('uploads.example/file');
      expect(message).not.toContain(signature);
      expect(message).not.toContain(token);
    });

    it('does not retain raw query or response secrets in HTTP errors', async () => {
      const signature = 'raw-error-signature';
      const state = 'raw-error-state';
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 500,
        text: async () => JSON.stringify({ state }),
        ok: false,
      } as Response);

      const [ok, error] = await makeHttpRequest(
        new URL(`https://api.example/fail?X-Amz-Signature=${signature}`)
      );
      const serialized = JSON.stringify(error);

      expect(ok).toBe(false);
      expect(serialized).toContain('api.example/fail');
      expect(serialized).not.toContain(signature);
      expect(serialized).not.toContain(state);
    });
  });

  describe('makeRequest', () => {
    it('passes the parsed URL and deadline to the request transport', async () => {
      mockFetchWithRetries.mockResolvedValueOnce({
        status: 200,
        text: async () => JSON.stringify({ success: true }),
        ok: true,
      } as Response);

      const [ok, error, data] = await makeRequest<{ success: boolean }>(
        'https://api.example.com/endpoint',
        { deadlineMs: 120_000 }
      );

      expect(ok).toBe(true);
      expect(error).toBeNull();
      expect(data).toEqual({ success: true });
      expect(mockFetchWithRetries).toHaveBeenCalledWith(
        expect.objectContaining({
          href: 'https://api.example.com/endpoint',
          host: 'api.example.com',
        }),
        expect.any(Object),
        undefined,
        120_000
      );
    });
  });
});
