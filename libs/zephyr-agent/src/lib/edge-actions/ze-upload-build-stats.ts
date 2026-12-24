import {
  ZE_API_ENDPOINT,
  ze_api_gateway,
  type BuildStatsResponse,
  type ZephyrBuildStats,
} from 'zephyr-edge-contract';
import { createHash } from 'node:crypto';
import { deployDeniedError, isDeniedOutcome } from '../deployment/deploy-denied';
import { readPendingList, type PendingList } from '../deployment/deploy-pending';
import { ZeErrors, ZephyrError } from '../errors';
import { makeRequest } from '../http/http-request';
import { ze_log } from '../logging';
import { getToken } from '../node-persist/token';

/** What the upload did with the app's tags and environments. */
export interface BuildStatsUpload {
  /**
   * Deployed tags and envs. Empty unless the upload waits for deployments
   * (`waitForCompletion`, set by `ZE_WAIT_FOR_DEPLOYMENTS`).
   */
  targets: string[];
  /**
   * Environments that keep their version until a profile Maintainer approves the deploy
   * (`outcome.pending`). Empty without an outcome, and while approvals are off.
   */
  pending: PendingList;
}

/**
 * @returns The deployed targets and the environments waiting for approval
 * @throws {@link ZephyrError} `ERR_DEPLOY_DENIED` when the upload outcome says a
 *   permission profile denied the deploy: the version is kept (its URL is in the message
 *   and `data.versionUrl`), and none of the app's tags or environments moved. A 403
 *   `ENVIRONMENT_DENIED` is passed through as the HTTP layer reports it, without the
 *   URL.
 */
export async function zeUploadBuildStats(
  dashData: ZephyrBuildStats
): Promise<BuildStatsUpload> {
  ze_log.upload('Uploading build stats to Zephyr...', dashData);

  const token = await getToken();

  const url = new URL(ze_api_gateway.build_stats, ZE_API_ENDPOINT());
  const idempotencyKey = createHash('sha256')
    .update(`${dashData.id}\0${dashData.app.buildId}`)
    .digest('hex');

  const [ok, cause, res] = await makeRequest<BuildStatsResponse>(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      credentialToken: token,
    },
    // This client reads the outcome below, so it asks the gateway to wait for it.
    JSON.stringify({ ...dashData, reportOutcome: true } satisfies ZephyrBuildStats)
  );

  // A refusal from a permission profile is final: report it as is.
  if (!ok && ZephyrError.is(cause, ZeErrors.ERR_DEPLOY_DENIED)) {
    throw cause;
  }

  if (!ok || res.status !== 'ok') {
    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'build stats',
      cause,
      data: {
        url: url.toString(),
      },
    });
  }

  // The API kept the version but moved nothing of the app
  // (ZephyrCloudIO/zephyr-cloud-io#4004). Only `result` decides.
  if (isDeniedOutcome(res.outcome)) {
    throw deployDeniedError(
      { name: dashData.app.name, uid: dashData.id, versionUrl: dashData.edge.versionUrl },
      { outcome: res.outcome, ignoredEnvs: res.ignoredEnvs }
    );
  }

  ze_log.upload('Build stats uploaded to Zephyr...');

  return { targets: res.targets ?? [], pending: readPendingList(res.outcome) };
}
