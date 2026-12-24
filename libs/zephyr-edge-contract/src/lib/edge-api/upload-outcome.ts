/** Only opted-in clients understand a 202 refusal. Never send this to a signed PUT. */
export const ZE_UPLOAD_OUTCOMES_HEADER = 'x-ze-upload-outcomes';

/** Successful uploadUrl reply. The PUT must carry any headers covered by the signature. */
export interface UploadUrlResponse {
  url: string;
  contentType: string;
  headers?: Record<string, string>;
}

/** File and uploadUrl responses that require no further upload to this edge. */
export type FileUploadSkip =
  | { outcome: 'skipped_existing'; message: string }
  | {
      outcome: 'skipped_too_large';
      message: string;
      size_bytes?: number;
      limit_bytes?: number;
      stored_size_bytes?: number;
    };
