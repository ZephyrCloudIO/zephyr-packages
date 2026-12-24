import { beforeEach, describe, expect, it, rs } from '@rstest/core';

import { createHttpResponseError, createUnreachableError } from './http-failure';
import * as httpRequest from './http-request';
import { uploadFile } from './upload-file';
import type { UploadableAsset } from 'zephyr-edge-contract';

// Mock dependencies
rs.mock('./http-request', { spy: true });

describe('uploadFile', () => {
  // Create mock for makeRequest
  const mockMakeRequest = rs.spyOn(httpRequest, 'makeRequest');

  beforeEach(() => {
    rs.clearAllMocks();
  });

  it('should upload a file successfully', async () => {
    // Mock successful response
    mockMakeRequest.mockResolvedValueOnce([true, null]);

    // Create test asset
    const hash = 'abc123';
    const asset: UploadableAsset = {
      path: 'assets/image.png',
      size: 1024,
      buffer: Buffer.from('test-content'),
    };

    // Create test config
    const config = {
      EDGE_URL: 'https://api.zephyr.com',
      jwt: 'test-jwt-token',
    };

    // Execute the function
    await uploadFile({ hash, asset }, config);

    // Verify makeRequest was called with correct arguments
    expect(mockMakeRequest).toHaveBeenCalledWith(
      {
        path: '/upload',
        base: 'https://api.zephyr.com',
        query: {
          type: 'file',
          hash: 'abc123',
          filename: 'assets/image.png',
        },
      },
      {
        method: 'POST',
        headers: {
          'x-ze-upload-outcomes': '1',
          'x-file-size': '1024',
          'x-file-path': 'assets/image.png',
          can_write_jwt: 'test-jwt-token',
          'Content-Type': 'application/octet-stream',
        },
      },
      asset.buffer
    );
  });

  it('distinguishes a storage-limit skip from a file already on the edge', async () => {
    const skip = {
      outcome: 'skipped_too_large',
      size_bytes: 78000000,
      limit_bytes: 26214400,
    };
    mockMakeRequest.mockResolvedValueOnce([true, null, skip]);
    mockMakeRequest.mockResolvedValueOnce([
      true,
      null,
      { message: 'Skipping upload for existing files.' },
    ]);
    mockMakeRequest.mockResolvedValueOnce([true, null, { outcome: 'skipped_existing' }]);
    mockMakeRequest.mockResolvedValueOnce([
      true,
      null,
      { outcome: 'stored', message: 'Skipping upload for existing files.' },
    ]);
    const file = {
      hash: 'abc123',
      asset: { path: 'main.bundle', size: skip.size_bytes, buffer: Buffer.alloc(1) },
    };
    const config = { EDGE_URL: 'https://edge.example', jwt: 'jwt' } as never;
    await expect(uploadFile(file, config)).resolves.toEqual(skip);
    await expect(uploadFile(file, config)).resolves.toBe('skipped_existing');
    await expect(uploadFile(file, config)).resolves.toBe('skipped_existing');
    await expect(uploadFile(file, config)).resolves.toBeUndefined();
  });

  it('should throw error if upload fails', async () => {
    // Mock error response
    const errorCause = new Error('Upload failed');
    mockMakeRequest.mockResolvedValueOnce([false, errorCause]);

    // Create test asset
    const hash = 'abc123';
    const asset: UploadableAsset = {
      path: 'assets/image.png',
      size: 1024,
      buffer: Buffer.from('test-content'),
    };

    // Create test config
    const config = {
      EDGE_URL: 'https://api.zephyr.com',
      jwt: 'test-jwt-token',
    };

    // Execute the function and expect it to throw
    await expect(uploadFile({ hash, asset }, config)).rejects.toThrow();

    // Reset the mock and set up for the second call
    mockMakeRequest.mockReset();
    mockMakeRequest.mockResolvedValueOnce([false, errorCause]);

    // Test that an error is thrown
    let errorThrown: any = null;
    try {
      await uploadFile({ hash, asset }, config);
    } catch (error) {
      errorThrown = error;
    }

    expect(errorThrown).not.toBeNull();
  });

  it('recognizes file-body 413s from older edges without guessing a limit', async () => {
    mockMakeRequest.mockResolvedValueOnce([
      false,
      createHttpResponseError({
        method: 'POST',
        url: 'https://edge.example/upload',
        status: 413,
        content: 'File is larger than an EdgeKV value can hold.',
      }),
    ]);
    const asset: UploadableAsset = {
      path: 'assets/model.bin',
      size: 734_003,
      buffer: Buffer.alloc(1),
    };

    const upload = uploadFile({ hash: 'abc123', asset }, {
      EDGE_URL: 'https://edge.example',
      jwt: 'jwt',
      PLATFORM: 'akamai',
    } as never);

    await expect(upload).resolves.toEqual({
      outcome: 'skipped_too_large',
      http_status: 413,
    });
  });

  describe('when the edge fails', () => {
    const asset: UploadableAsset = {
      path: 'assets/canvaskit.wasm',
      size: 9_338_200,
      buffer: Buffer.alloc(1),
    };
    const config = { EDGE_URL: 'https://edge.example', jwt: 'jwt' } as never;
    const serverError = () =>
      createHttpResponseError({
        method: 'POST',
        url: 'https://edge.example/upload',
        status: 500,
        content: 'storage is busy',
      });

    it('retries a 500 and names the asset, status and body when it keeps failing', async () => {
      mockMakeRequest.mockResolvedValue([false, serverError()]);

      const error = await uploadFile({ hash: 'abc123', asset }, config).catch((e) => e);

      expect(mockMakeRequest).toHaveBeenCalledTimes(4);
      expect(error.message).toContain('assets/canvaskit.wasm');
      expect(error.message).toContain('abc123');
      expect(error.message).toContain('9338200 bytes');
      expect(error.message).toContain('HTTP 500: storage is busy');
      expect(error.message).toContain('after retries (4 attempts)');
      expect(error.data).toMatchObject({ status: 500, attempts: 4, hash: 'abc123' });
    });

    it('retries a socket error and succeeds when the edge recovers', async () => {
      mockMakeRequest
        .mockResolvedValueOnce([
          false,
          createUnreachableError({
            method: 'POST',
            url: 'https://edge.example/upload',
            failure: 'network',
            detail: 'The request failed (ECONNRESET)',
          }),
        ])
        .mockResolvedValueOnce([true, null]);

      await uploadFile({ hash: 'abc123', asset }, config);

      expect(mockMakeRequest).toHaveBeenCalledTimes(2);
    });

    it('does not retry a status that retrying cannot fix, nor say it retried', async () => {
      mockMakeRequest.mockResolvedValue([
        false,
        createHttpResponseError({
          method: 'POST',
          url: 'https://edge.example/upload',
          status: 400,
          content: 'bad request',
        }),
      ]);

      const error = await uploadFile({ hash: 'abc123', asset }, config).catch((e) => e);

      expect(mockMakeRequest).toHaveBeenCalledTimes(1);
      expect(error.message).toContain('HTTP 400: bad request');
      expect(error.message).not.toContain('after retries');
    });
  });
});
