import { ZE_UPLOAD_OUTCOMES_HEADER, type UploadableAsset } from 'zephyr-edge-contract';
import { ZeErrors, ZephyrError } from '../errors';
import type { ZeApplicationConfig } from '../node-persist/upload-provider-options';
import {
  fileSizeRefusal,
  fileUploadResult,
  type FileUploadResult,
} from './upload-response';
import { makeRequest } from './http-request';

export interface UploadFileProps {
  hash: string;
  asset: UploadableAsset;
}

export async function uploadFile(
  { hash, asset }: UploadFileProps,
  { EDGE_URL, jwt }: ZeApplicationConfig
): Promise<FileUploadResult> {
  const type = 'file';

  const options: RequestInit = {
    method: 'POST',
    headers: {
      [ZE_UPLOAD_OUTCOMES_HEADER]: '1',
      'x-file-size': asset.size.toString(),
      'x-file-path': asset.path,
      can_write_jwt: jwt,
      'Content-Type': 'application/octet-stream',
    },
  };

  const [ok, cause, result] = await makeRequest<unknown>(
    {
      path: '/upload',
      base: EDGE_URL,
      query: { type, hash, filename: asset.path },
    },
    options,
    asset.buffer
  );

  if (!ok) {
    const skipped = fileSizeRefusal(cause);
    if (skipped) return skipped;
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'file',
      cause,
    });
  }

  return fileUploadResult(result);
}
