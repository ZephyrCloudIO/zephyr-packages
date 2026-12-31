import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import { uploadAssets } from './upload';

rs.mock('./build-stats', () => ({
  getBuildStats: rs.fn().mockResolvedValue({}),
}));

rs.mock('zephyr-agent', () => ({
  logFn: rs.fn(),
  ZephyrError: { format: (error: unknown) => String(error) },
}));

describe('CLI upload lifecycle', () => {
  const engine = {
    build_id: Promise.resolve('build-id'),
    start_new_build: rs.fn(),
    upload_assets: rs.fn(),
    build_finished: rs.fn(),
    build_failed: rs.fn(),
  };

  beforeEach(() => {
    rs.clearAllMocks();
    engine.start_new_build.mockResolvedValue(undefined);
    engine.upload_assets.mockResolvedValue(undefined);
    engine.build_finished.mockResolvedValue(undefined);
  });

  it('rolls back a failed upload and permits a later invocation to retry', async () => {
    const uploadFailure = new Error('upload failed');
    engine.upload_assets.mockRejectedValueOnce(uploadFailure);
    const options = { zephyr_engine: engine, assetsMap: {} } as never;

    await expect(uploadAssets(options)).rejects.toBe(uploadFailure);
    await expect(uploadAssets(options)).resolves.toEqual({
      versionUrl: null,
      targetUrls: [],
      skippedFiles: [],
      pendingApprovals: [],
      pendingApprovalsUnreadable: 0,
    });

    expect(engine.build_failed).toHaveBeenCalledTimes(1);
    expect(engine.build_failed).toHaveBeenCalledWith(uploadFailure);
    expect(engine.start_new_build).toHaveBeenCalledTimes(2);
    expect(engine.build_finished).toHaveBeenCalledTimes(1);
  });

  it('includes the queued publication ID before build_finished resets it', async () => {
    const pendingPublicationId = '0190a1b2-0000-7000-8000-000000000003';
    const queued = {
      ...engine,
      pending_publication_id: pendingPublicationId as string | null,
    };
    queued.build_finished.mockImplementationOnce(async () => {
      queued.pending_publication_id = null;
    });

    await expect(
      uploadAssets({ zephyr_engine: queued as never, assetsMap: {} })
    ).resolves.toMatchObject({
      versionUrl: null,
      targetUrls: [],
      pendingPublicationId,
    });
    expect(queued.pending_publication_id).toBeNull();
  });

  it('passes every sidecar config and build-stat entry without selecting a first config', async () => {
    const mfConfigs = [
      { name: 'desktop', filename: 'targets/desktop/remoteEntry.mjs' },
      { name: 'quickjs', filename: 'targets/quickjs/remoteEntry.mjs' },
    ];
    const federation = [
      { name: 'desktop', remote: 'targets/desktop/remoteEntry.mjs' },
      { name: 'quickjs', remote: 'targets/quickjs/remoteEntry.mjs' },
    ];
    const assetsMap = {};

    await uploadAssets({
      zephyr_engine: engine as never,
      assetsMap,
      publicationMetadata: { mfConfigs, federation },
    });

    const uploadProps = engine.upload_assets.mock.calls[0]?.[0] as Record<
      string,
      unknown
    >;
    expect(uploadProps).toMatchObject({
      assetsMap,
      buildStats: { federation },
      mfConfigs,
    });
    expect(uploadProps).not.toHaveProperty('mfConfig');
  });

  it('returns the URLs, skipped files and pending approvals captured before build_finished resets them', async () => {
    const skipped = {
      path: 'app.js',
      target: 'environment',
      environment: 'preview',
      provider: 'fastly',
      outcome: 'skipped_too_large',
      sizeBytes: 100,
    };
    const pending = {
      requestId: '0190a1b2-0000-7000-8000-000000000050',
      environment: { id: '0190a1b2-0000-7000-8000-000000000010', name: 'production' },
      requiredApprovals: 1,
      url: 'https://app.zephyr-cloud.io/acme/site/environments/production',
      approvers: 2,
    };
    const state = {
      skipped_files: [skipped],
      version_url: 'https://acme-1-site-acme.zephyrcloud.app',
      target_urls: ['https://site-acme.zephyrcloud.app'],
      pending_approvals: { entries: [pending], unreadable: 1 },
    };
    Object.assign(engine, state);
    engine.build_finished.mockImplementationOnce(async () => {
      state.skipped_files.length = 0;
      Object.assign(engine, {
        version_url: null,
        target_urls: null,
        skipped_files: undefined,
        pending_approvals: null,
      });
    });

    await expect(
      uploadAssets({ zephyr_engine: engine as never, assetsMap: {} })
    ).resolves.toEqual({
      versionUrl: state.version_url,
      targetUrls: state.target_urls,
      skippedFiles: [skipped],
      pendingApprovals: [pending],
      pendingApprovalsUnreadable: 1,
    });
    Object.assign(engine, {
      version_url: undefined,
      target_urls: undefined,
      pending_approvals: undefined,
    });
  });
});
