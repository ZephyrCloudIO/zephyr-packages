import { describe, expect, it } from '@rstest/core';
import { createHttpResponseError } from './http-failure';
import { fileSizeRefusal, parseUploadUrlResponse } from './upload-response';

const signed = { url: 'https://storage.example/file', contentType: 'text/javascript' };

describe('signed upload responses', () => {
  it('preserves signed headers while dropping unrelated outcome fields', () => {
    const headers = { 'x-amz-content-sha256': 'signed-hash' };
    expect(parseUploadUrlResponse({ ...signed, headers, outcome: 'signed' })).toEqual({
      ...signed,
      headers,
    });
  });

  it.each([
    null,
    { ...signed, url: 'invalid' },
    { ...signed, contentType: '  ' },
    { ...signed, headers: [] },
    { ...signed, headers: { value: 123 } },
    { ...signed, headers: { 'X-Ze-Upload-Outcomes': '1' } },
    { ...signed, headers: { value: 'bad\r\nheader' } },
  ])('rejects malformed or unsafe signing data %j', (value) => {
    expect(() => parseUploadUrlResponse(value)).toThrow();
  });
});

describe('file-body HTTP 413', () => {
  function failure(status: number, content: string) {
    return createHttpResponseError({
      status,
      content,
      url: 'https://edge.example/upload',
      method: 'POST',
    });
  }

  it('only carries safe numeric size fields from Problem Details', () => {
    const error = failure(
      413,
      JSON.stringify({
        status: 413,
        detail: 'untrusted text',
        size_bytes: 700_000,
        stored_size_bytes: 1_200_000,
        limit_bytes: 999_999,
      })
    );
    expect(fileSizeRefusal(error)).toEqual({
      outcome: 'skipped_too_large',
      http_status: 413,
      size_bytes: 700_000,
      stored_size_bytes: 1_200_000,
      limit_bytes: 999_999,
    });
  });

  it('ignores malformed sizes and keeps unrelated HTTP failures fatal', () => {
    const content = JSON.stringify({
      size_bytes: -2,
      stored_size_bytes: 1.5,
      limit_bytes: '999999',
    });
    expect(fileSizeRefusal(failure(413, content))).toEqual({
      outcome: 'skipped_too_large',
      http_status: 413,
    });
    expect(fileSizeRefusal(failure(500, content))).toBeUndefined();
  });
});
