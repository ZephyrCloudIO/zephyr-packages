import {
  safe_json_parse,
  ZE_API_ENDPOINT,
  ze_api_gateway,
  type BuildStatsResponse,
  type ZephyrBuildStats,
} from 'zephyr-edge-contract';
import { createHash } from 'node:crypto';
import { deployDeniedError, isDeniedOutcome } from '../deployment/deploy-denied';
import { readPendingList, type PendingList } from '../deployment/deploy-pending';
import { isRecord, isUuid } from '../deployment/printable';
import { ZeErrors, ZephyrError } from '../errors';
import { getHttpErrorContent, getHttpErrorStatus } from '../http/http-failure';
import { makeRequest } from '../http/http-request';
import { ze_log } from '../logging';
import { getToken } from '../node-persist/token';

/** What the upload did with the app's tags and environments. */
export interface BuildStatsUpload {
  /** Confirmed tags and environments. Empty while publication is pending. */
  targets: string[];
  /** A queued publication retry, independent of environment approvals. */
  pendingPublicationId?: string;
  /**
   * Environments that keep their version until a profile Maintainer approves the deploy
   * (`outcome.pending`). Empty without an outcome, and while approvals are off.
   */
  pending: PendingList;
}

function unconfirmedPublication(status?: number, body?: unknown) {
  const id =
    isRecord(body) && isUuid(body['publicationAttemptId'])
      ? body['publicationAttemptId']
      : undefined;
  const conflict = status === 409 && !id;
  const summary = conflict ? 'Publication conflict' : 'Publication unconfirmed';
  return new ZephyrError(ZeErrors.ERR_PUBLICATION_UNCONFIRMED, {
    detail: `${summary}${status ? ` (HTTP ${status})` : ''}.${id ? ` Attempt ${id}.` : ''}`,
    data: {
      ...(status && { httpStatus: status }),
      ...(id && { publicationAttemptId: id }),
    },
  });
}

/**
 * @returns The deployed targets and the environments waiting for approval
 * @throws {@link ZephyrError} `ERR_DEPLOY_DENIED` when the upload outcome says a
 *   permission profile denied the deploy. Only confirmed version URLs are shown. None of
 *   the app's tags or environments moved. A 403 `ENVIRONMENT_DENIED` is passed through as
 *   the HTTP layer reports it, without the URL.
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

  const [ok, cause, res, status] = await makeRequest<BuildStatsResponse>(
    url,
    {
      method: 'POST',
      includeStatus: true,
      // A lost response may follow a committed build. Older APIs can ignore the key.
      retries: 0,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      credentialToken: token,
    },
    // Older gateways only read reportOutcome. Keep asking for the permission decision.
    JSON.stringify({
      ...dashData,
      reportOutcome: true,
      reportPublication: true,
    } satisfies ZephyrBuildStats)
  );

  // A refusal from a permission profile is final: report it as is.
  if (!ok && ZephyrError.is(cause, ZeErrors.ERR_DEPLOY_DENIED)) {
    throw cause;
  }

  // The API kept the version but moved nothing of the app
  // (ZephyrCloudIO/zephyr-cloud-io#4004). Only `result` decides.
  if (ok && isDeniedOutcome(res?.outcome)) {
    const versionUrl = dashData.edge.versionUrl;
    const confirmed =
      !!versionUrl &&
      status === 200 &&
      res.status === 'ok' &&
      Array.isArray(res.targets) &&
      res.targets.includes(versionUrl);
    throw deployDeniedError(
      {
        name: dashData.app.name,
        uid: dashData.id,
        versionUrl: confirmed ? versionUrl : undefined,
      },
      { outcome: res.outcome, ignoredEnvs: res.ignoredEnvs }
    );
  }

  if (
    ok &&
    status === 202 &&
    res?.status === 'pending' &&
    isUuid(res.publicationAttemptId) &&
    !dashData.waitForCompletion
  ) {
    return {
      targets: [],
      pendingPublicationId: res.publicationAttemptId,
      pending: readPendingList(res.outcome),
    };
  }

  if (!ok) {
    const httpStatus = getHttpErrorStatus(cause);
    if (
      httpStatus === 409 ||
      (httpStatus !== undefined && httpStatus >= 200 && httpStatus < 300) ||
      ZephyrError.is(cause, ZeErrors.ERR_ZEPHYR_UNREACHABLE)
    ) {
      const content =
        getHttpErrorContent(cause) ??
        (ZephyrError.is(cause) ? cause.data?.['response'] : undefined);
      throw unconfirmedPublication(
        httpStatus,
        typeof content === 'string' ? safe_json_parse<unknown>(content) : undefined
      );
    }

    throw new ZephyrError(ZeErrors.ERR_FAILED_UPLOAD, {
      type: 'build stats',
      cause,
      data: {
        url: url.toString(),
      },
    });
  }

  if (
    status !== 200 ||
    res?.status !== 'ok' ||
    (res.targets != null &&
      (!Array.isArray(res.targets) ||
        !res.targets.every((url) => typeof url === 'string')))
  ) {
    throw unconfirmedPublication(status, res);
  }

  ze_log.upload('Build stats uploaded to Zephyr...');

  return { targets: res.targets ?? [], pending: readPendingList(res.outcome) };
}
