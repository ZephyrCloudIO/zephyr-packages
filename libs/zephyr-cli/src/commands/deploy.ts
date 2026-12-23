import { access, constants } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  ZephyrEngine,
  logFn,
  ZephyrError,
  ZeErrors,
  isZephyrDisabled,
  ZE_DISABLED_MESSAGE,
  type PendingApproval,
} from 'zephyr-agent';
import type { ZephyrBuildTarget } from 'zephyr-edge-contract';
import { extractAssetsFromDirectory } from '../lib/extract-assets';
import { loadPublicationMetadata } from '../lib/publication-metadata';
import { uploadAssets } from '../lib/upload';

export interface DeployOptions {
  directory: string;
  target?: ZephyrBuildTarget;
  verbose?: boolean;
  ssr?: boolean;
  /** JSON sidecar emitted by a TAP SDK or compatible bundler. */
  metadataPath?: string;
  cwd: string;
}

/** What `deploy --format json` prints. */
export interface DeployResult {
  applicationUid: string;
  /** The immutable URL of this version, or `null` when Zephyr returned none. */
  versionUrl: string | null;
  /** Tag and environment URLs this version now serves. */
  targetUrls: string[];
  /**
   * Environments that keep their version until a profile Maintainer approves the deploy,
   * each with the request id and the page where it is approved. Empty when none waits.
   */
  pendingApprovals: PendingApproval[];
  /**
   * Pending requests the response listed that could not be read; not in
   * `pendingApprovals`.
   */
  pendingApprovalsUnreadable: number;
}

/** What `deploy --format json` prints when `ZE_DISABLED=true` skipped the deployment. */
export interface DeploySkippedResult {
  skipped: true;
  reason: 'ZE_DISABLED';
}

/**
 * Deploy command: Upload pre-built assets from a directory to Zephyr. This is similar to
 * the standalone zephyr-cli tool.
 */
export async function deployCommand(
  options: DeployOptions
): Promise<DeployResult | DeploySkippedResult> {
  const { directory, target, verbose, ssr, metadataPath, cwd } = options;

  // Resolve the directory path
  const directoryPath = resolve(cwd, directory);

  // Check if directory exists
  try {
    await access(directoryPath, constants.F_OK);
  } catch {
    throw new ZephyrError(ZeErrors.ERR_UNKNOWN, {
      message: `Directory does not exist: ${directoryPath}`,
    });
  }

  // Skip mode: nothing is read, authenticated or sent to Zephyr.
  if (isZephyrDisabled()) {
    logFn('warn', ZE_DISABLED_MESSAGE);
    return { skipped: true, reason: 'ZE_DISABLED' };
  }

  if (verbose) {
    logFn('info', `Uploading assets from: ${directoryPath}`);
  }

  // Validate the SDK sidecar before opening a build session. A TAP publication must
  // never reach the upload lifecycle without its typed Federation contract.
  const publicationMetadata = await loadPublicationMetadata({
    metadataPath,
    cwd,
    target,
  });

  // Initialize ZephyrEngine with project root context
  const zephyr_engine = await ZephyrEngine.create({
    builder: 'unknown',
    context: cwd,
    ...(target === undefined ? {} : { target }),
  });

  // Set SSR flag if specified
  if (ssr) {
    zephyr_engine.env.ssr = true;
  }

  // Extract assets from the directory
  if (verbose) {
    logFn('info', 'Extracting assets from directory...');
  }
  let assetsMap;
  try {
    assetsMap = await extractAssetsFromDirectory(directoryPath, { target });
  } catch (error: unknown) {
    if (zephyr_engine.hasActiveBuild) {
      await zephyr_engine.build_failed(error);
    }
    throw error;
  }

  if (verbose) {
    const assetCount = Object.keys(assetsMap).length;
    logFn('info', `Found ${assetCount} assets to upload`);
  }

  // Upload assets
  const uploaded = await uploadAssets({
    zephyr_engine,
    assetsMap,
    publicationMetadata,
  });

  if (verbose) {
    logFn('info', 'Upload completed successfully');
  }

  return { applicationUid: zephyr_engine.application_uid, ...uploaded };
}
