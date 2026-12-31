import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';
import type { ZeApplicationConfig } from '../../lib/node-persist/upload-provider-options';
import { PUBLIC_PENDING_STEP_SUMMARY } from '../../lib/deployment/pending-step-summary';
import { ZeErrors, ZephyrError } from '../../lib/errors';
import { getRequestIdentity } from '../../lib/http/request-identity';
import { ApplicationContext, ZephyrEngine } from '../../index';
import { create_dependency_build_context } from '../resolve_remote_dependency';

const mocks = rs.hoisted(() => ({
  getBuildId: rs.fn(),
  getHashList: rs.fn(),
  createLogger: rs.fn(),
  logEvent: rs.fn(),
  getZephyrConfig: rs.fn(),
  mergeRemoteDependencies: rs.fn(),
  getPackageJson: rs.fn(),
  getGitInfo: rs.fn(),
  checkAuth: rs.fn(),
  getApplicationConfiguration: rs.fn(),
  maybeShowOutdatedPluginWarning: rs.fn(),
}));

rs.mock('../../lib/edge-requests/get-build-id', () => ({
  getBuildId: mocks.getBuildId,
}));
rs.mock('../../lib/edge-hash-list/distributed-hash-control', () => ({
  get_hash_list: mocks.getHashList,
}));
rs.mock('../../lib/logging', () => ({
  ze_log: {
    init: rs.fn(),
    app: rs.fn(),
    upload: rs.fn(),
    config: rs.fn(),
  },
}));
rs.mock('../../lib/logging/ze-log-event', () => ({
  logger: mocks.createLogger,
  logFn: rs.fn(),
}));
rs.mock('../../lib/build-context/zephyr-config', () => ({
  getZephyrConfig: mocks.getZephyrConfig,
  mergeRemoteDependencies: mocks.mergeRemoteDependencies,
}));
rs.mock('../../lib/build-context/ze-util-read-package-json', () => ({
  getPackageJson: mocks.getPackageJson,
}));
rs.mock('../../lib/build-context/ze-util-get-git-info', () => ({
  getGitInfo: mocks.getGitInfo,
}));
rs.mock('../../lib/auth/login', () => ({ checkAuth: mocks.checkAuth }));
rs.mock('../../lib/edge-requests/get-application-configuration', () => ({
  getApplicationConfiguration: mocks.getApplicationConfiguration,
}));
rs.mock('../../lib/version/outdated-plugin-warning', () => ({
  maybeShowOutdatedPluginWarning: mocks.maybeShowOutdatedPluginWarning,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function appConfig(): ZeApplicationConfig {
  return {
    application_uid: 'app.project.org',
    BUILD_ID_ENDPOINT: '/build-id',
    EDGE_URL: 'https://edge.example',
    DELIMITER: '-',
    PLATFORM: 'cloudflare' as never,
    email: 'developer@example.com',
    jwt: 'jwt',
    user_uuid: 'user-id',
    username: 'developer',
  };
}

function engine(): ZephyrEngine {
  const value = Object.create(ZephyrEngine.prototype) as ZephyrEngine;
  value.application_uid = 'app.project.org';
  value.applicationProperties = {
    name: 'app',
    project: 'project',
    org: 'org',
    version: '1.0.0',
  };
  value.application_configuration = Promise.resolve(appConfig());
  value.gitProperties = { git: {} } as never;
  value.env = { isCI: false, target: 'web', ssr: false };
  value.zephyrConfig = {};
  value.builder = 'vite';
  value.federated_dependencies = null;
  return value;
}

describe('ZephyrEngine build lifecycle', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mocks.getHashList.mockResolvedValue({ hash_set: new Set<string>() });
    mocks.createLogger.mockReturnValue(mocks.logEvent);
    mocks.checkAuth.mockResolvedValue(undefined);
    mocks.maybeShowOutdatedPluginWarning.mockResolvedValue(undefined);
  });

  it('loads one immutable config and uses it for package, git, and app identity', async () => {
    const config = Object.freeze({
      org: 'configured-org',
      project: 'configured-project',
      appName: 'configured-app',
    });
    mocks.getZephyrConfig.mockReturnValue(config);
    mocks.getPackageJson.mockResolvedValue({ name: 'package-app', version: '1.0.0' });
    mocks.getGitInfo.mockResolvedValue({
      app: { org: config.org, project: config.project },
      git: {
        name: 'Developer',
        email: 'developer@example.com',
        branch: 'no-git-user-id-20260908',
        commit: 'fallback-deployment-1788912000000',
      },
    });
    mocks.getApplicationConfiguration.mockResolvedValue(appConfig());
    mocks.getBuildId.mockResolvedValue('configured-build-id');

    const value = await ZephyrEngine.create({
      builder: 'vite',
      context: '/workspace/configured-app',
    });

    expect(mocks.getZephyrConfig).toHaveBeenCalledTimes(1);
    expect(mocks.getPackageJson).toHaveBeenCalledWith(
      '/workspace/configured-app',
      config
    );
    expect(mocks.getGitInfo).toHaveBeenCalledWith('/workspace/configured-app', config);
    expect(value.applicationProperties).toEqual({
      org: 'configured-org',
      project: 'configured-project',
      name: 'configured-app',
      version: '1.0.0',
    });
    expect(value.application_uid).toBe(
      'configured-app.configured-project.configured-org'
    );
    value.build_failed();
  });

  describe('Build Env', () => {
    const originalZeEnv = process.env['ZE_ENV'];

    afterEach(() => {
      if (originalZeEnv === undefined) delete process.env['ZE_ENV'];
      else process.env['ZE_ENV'] = originalZeEnv;
    });

    async function createWithConfigBuildEnv(): Promise<ZephyrEngine> {
      mocks.getZephyrConfig.mockReturnValue({ buildEnv: 'production-${target}' });
      mocks.getPackageJson.mockResolvedValue({ name: 'app', version: '1.0.0' });
      mocks.getGitInfo.mockResolvedValue({
        app: { org: 'org', project: 'project' },
        git: { name: 'Dev', email: 'dev@example.com', branch: 'main', commit: 'c0ffee' },
      });
      mocks.getApplicationConfiguration.mockResolvedValue(appConfig());
      mocks.getBuildId.mockResolvedValue('7');
      // Adapters such as Metro and Re.Pack learn the target after the engine exists.
      return ZephyrEngine.create({ builder: 'metro', context: '/workspace/app' });
    }

    function loggedBuildEnv(): unknown {
      return mocks.logEvent.mock.calls
        .map(([event]) => event as { action?: string; message?: string })
        .find((event) => event.action === 'build:info:env')?.message;
    }

    it('labels every consumer with the config Build Env for the final target', async () => {
      delete process.env['ZE_ENV'];
      const value = await createWithConfigBuildEnv();
      expect(value.env.env).toBe('production-web');

      value.env.target = 'ios';

      expect(value.env.env).toBe('production-ios');
      // xpack build stats send the env object itself as `context`.
      expect(JSON.parse(JSON.stringify(value.env))).toMatchObject({
        env: 'production-ios',
      });
      const buildContext = await create_dependency_build_context(value, 'ios');
      expect(JSON.parse(Buffer.from(buildContext, 'base64').toString())).toMatchObject({
        env: 'production-ios',
      });

      await value.build_finished();
      expect(loggedBuildEnv()).toMatch(
        /^Using build env: .*production-ios.*\(from zephyr\.config\)$/
      );
    });

    it('lets a non-empty ZE_ENV win over the config Build Env', async () => {
      process.env['ZE_ENV'] = 'other';
      const value = await createWithConfigBuildEnv();
      value.env.target = 'android';

      expect(value.env.env).toBe('other');
      await value.build_finished();
      expect(loggedBuildEnv()).toMatch(/^Using build env: .*other.*\(from ZE_ENV\)$/);
    });
  });

  describe('build_finished with pending deploy approvals', () => {
    const pending = {
      requestId: '0190a1b2-0000-7000-8000-000000000050',
      environment: { id: '0190a1b2-0000-7000-8000-000000000010', name: 'production' },
      requiredApprovals: 1,
      url: 'https://app.zephyr-cloud.io/org/project/app/environments/production',
      approvers: 2,
    };
    const ciVariables = [
      'GITHUB_ACTIONS',
      'GITHUB_WORKFLOW',
      'GITHUB_STEP_SUMMARY',
      'GITHUB_EVENT_PATH',
      'GITLAB_CI',
      'CI_SERVER_NAME',
      'CI_PROJECT_VISIBILITY',
    ] as const;
    const ciBefore = ciVariables.map((name) => process.env[name]);

    beforeEach(() => {
      for (const name of ciVariables) delete process.env[name];
    });

    afterEach(() => {
      ciVariables.forEach((name, index) => {
        const value = ciBefore[index];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      });
    });

    let directory: string;
    let stepSummary: string;

    function setGitHubRepository(repository: { private: boolean }): void {
      const eventPath = join(directory, 'event.json');
      writeFileSync(eventPath, JSON.stringify({ repository }));
      process.env['GITHUB_ACTIONS'] = 'true';
      process.env['GITHUB_EVENT_PATH'] = eventPath;
    }

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'ze-engine-summary-'));
      stepSummary = join(directory, 'summary.md');
      writeFileSync(stepSummary, '');
      process.env['GITHUB_STEP_SUMMARY'] = stepSummary;
      setGitHubRepository({ private: true });
    });

    afterEach(() => {
      rmSync(directory, { recursive: true, force: true });
    });

    function finishedEngine(): ZephyrEngine {
      const value = engine();
      value.logger = Promise.resolve(mocks.logEvent as never);
      value.build_start_time = Date.now();
      value.version_url = 'https://app-1.edge.example';
      value.target_urls = ['https://tag.edge.example'];
      value.build_stats_time = 5;
      return value;
    }

    function loggedPending(): { message: string; data?: unknown } | undefined {
      return mocks.logEvent.mock.calls
        .map(([event]) => event as { action?: string; message: string; data?: unknown })
        .find((event) => event.action === 'deploy:pending');
    }

    it('reports queued publication without URLs and still reports approvals', async () => {
      const value = finishedEngine();
      const attemptId = '0190a1b2-0000-7000-8000-000000000003';
      value.pending_publication_id = attemptId;
      value.pending_approvals = { entries: [pending], unreadable: 0 };
      await value.build_finished();

      expect(loggedPending()?.message).toContain('Publication pending');
      expect(loggedPending()?.message).not.toContain(attemptId);
      expect(mocks.logEvent).not.toHaveBeenCalledWith(
        expect.objectContaining({ action: 'deploy:url' })
      );
      expect(readFileSync(stepSummary, 'utf8')).toContain(pending.url);
      expect(value.pending_publication_id).toBeNull();
    });

    it('prints each waiting environment with its link, succeeds and resets the list', async () => {
      const value = finishedEngine();
      value.pending_approvals = { entries: [pending], unreadable: 0 };

      await expect(value.build_finished()).resolves.toBeUndefined();

      expect(loggedPending()).toMatchObject({
        data: { pending_count: 1, request_ids: [pending.requestId] },
      });
      expect(loggedPending()?.message).toBe(
        [
          '',
          'Deploy pending approval for app (version uploaded; 1 environment waits for approval)',
          `  production  pending approval (needs 1 approval)  ${pending.url}`,
          '  approvers: profile Maintainers (production: 2); see their names in Zephyr',
        ].join('\n')
      );
      expect(value.pending_approvals).toBeNull();
    });

    it('links each waiting environment on the GitHub run summary page', async () => {
      const value = finishedEngine();
      value.pending_approvals = { entries: [pending], unreadable: 0 };

      await value.build_finished();

      const text = readFileSync(stepSummary, 'utf8');
      expect(text).toContain('### ⏳ <code>app</code>: deploy waiting for approval');
      expect(text).toContain(`[Review and approve in Zephyr](${pending.url})`);
    });

    it('passes and still prints the link when the run summary cannot be written', async () => {
      process.env['GITHUB_STEP_SUMMARY'] = join(directory, 'missing', 'summary.md');
      const value = finishedEngine();
      value.pending_approvals = { entries: [pending], unreadable: 0 };

      await expect(value.build_finished()).resolves.toBeUndefined();

      expect(loggedPending()?.message).toContain(pending.url);
    });

    it('prints no names, counts or links where the log may be public', async () => {
      setGitHubRepository({ private: false });
      const value = finishedEngine();
      value.pending_approvals = { entries: [pending], unreadable: 0 };

      await value.build_finished();

      expect(loggedPending()?.message).toBe(
        [
          '',
          'Deploy pending approval (version uploaded)',
          '  open Zephyr to review it; details are not printed where the log may be public',
        ].join('\n')
      );
      expect(readFileSync(stepSummary, 'utf8')).toBe(
        `\n\n${PUBLIC_PENDING_STEP_SUMMARY}\n`
      );
    });

    it('prints nothing about approvals when no environment waits', async () => {
      const value = finishedEngine();
      value.pending_approvals = { entries: [], unreadable: 0 };

      await value.build_finished();

      expect(loggedPending()).toBeUndefined();
      expect(readFileSync(stepSummary, 'utf8')).toBe('');
      expect(mocks.logEvent).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'deploy:url' })
      );
    });
  });

  it('identifies the builder and plugin on requests made before the build ID exists', async () => {
    const identities: Record<string, ReturnType<typeof getRequestIdentity>> = {};
    mocks.getZephyrConfig.mockReturnValue({});
    mocks.getPackageJson.mockResolvedValue({
      name: 'package-app',
      version: '1.0.0',
      devDependencies: { 'vite-plugin-zephyr': '^1.8.0' },
    });
    mocks.getGitInfo.mockResolvedValue({
      app: { org: 'org', project: 'project' },
      git: {
        name: 'Developer',
        email: 'dev@example.com',
        branch: 'main',
        commit: 'c0ffee',
      },
    });
    mocks.checkAuth.mockImplementation(async () => {
      identities['auth'] = getRequestIdentity();
    });
    mocks.getApplicationConfiguration.mockImplementation(async () => {
      identities['config'] = getRequestIdentity();
      return appConfig();
    });
    mocks.getBuildId.mockImplementation(async () => {
      identities['buildId'] = getRequestIdentity();
      return '11887';
    });
    mocks.getHashList.mockImplementation(async () => {
      identities['hashList'] = getRequestIdentity();
      return { hash_set: new Set<string>() };
    });

    const value = await ZephyrEngine.create({
      builder: 'vite',
      context: '/workspace/app',
    });
    await value.hash_list;

    for (const step of ['auth', 'config', 'buildId', 'hashList']) {
      const identity = identities[step];
      expect({ step, builder: identity?.builder, plugin: identity?.plugin }).toEqual({
        step,
        builder: 'vite',
        plugin: 'vite-plugin-zephyr',
      });
      expect({ step, buildId: identity?.buildId }).toEqual({ step, buildId: undefined });
    }
    value.build_failed();
  });

  it('never sends the previous build ID while fetching the next one', async () => {
    const value = engine();
    value.plugin_identity = { name: 'vite-plugin-zephyr', version: '1.8.0' };
    value.build_id = Promise.resolve('11887');
    let identity: ReturnType<typeof getRequestIdentity>;
    mocks.getBuildId.mockImplementation(async () => {
      identity = getRequestIdentity();
      return '11888';
    });

    await value.start_new_build();

    await expect(value.build_id).resolves.toBe('11888');
    expect(identity!).toMatchObject({ builder: 'vite', plugin: 'vite-plugin-zephyr' });
    expect(identity!.buildId).toBeUndefined();
  });

  it('preserves each stable reason through the public engine entry', async () => {
    const failures = [
      new ZephyrError(ZeErrors.ERR_NO_GIT_INFO, {
        message: 'Stable Git metadata is required',
        operation: 'resolve-git-metadata',
      }),
      new ZephyrError(ZeErrors.ERR_AUTH_ERROR, {
        message: 'Browser authentication timed out',
        operation: 'get-user-info',
      }),
      new ZephyrError(ZeErrors.ERR_AUTH_FORBIDDEN_ERROR, {
        message: 'Target access denied',
        operation: 'get-user-info',
      }),
      new ZephyrError(ZeErrors.ERR_HTTP_ERROR, {
        method: 'GET',
        url: 'https://api.zephyr-cloud.io/v2/user/me',
        status: 503,
        content: 'Service unavailable',
        operation: 'get-user-info',
      }),
    ];
    mocks.getZephyrConfig.mockReturnValue({});
    mocks.getPackageJson.mockResolvedValue({ name: 'package-app', version: '1.0.0' });

    for (const failure of failures) {
      mocks.getGitInfo.mockRejectedValueOnce(failure);
      await expect(
        ZephyrEngine.create({ builder: 'vite', context: '/workspace/no-git-app' })
      ).rejects.toBe(failure);
      expect(failure.reason).toBe(failure.code);
    }
  });

  it('preserves configuration and Build-ID reasons through the public engine entry', async () => {
    const forbidden = new ZephyrError(ZeErrors.ERR_AUTH_FORBIDDEN_ERROR, {
      message: 'Target access denied',
    });
    const configFailure = new ZephyrError(ZeErrors.ERR_LOAD_APP_CONFIG, {
      application_uid: 'app.project.org',
      operation: 'get-application-config',
      cause: forbidden,
    });
    const unavailable = new ZephyrError(ZeErrors.ERR_HTTP_ERROR, {
      method: 'GET',
      url: 'https://build-id.example/',
      status: 503,
      content: 'Service unavailable',
    });
    const buildIdFailure = new ZephyrError(ZeErrors.ERR_GET_BUILD_ID, {
      application_uid: 'app.project.org',
      username: 'developer',
      operation: 'create-build-id',
      cause: unavailable,
    });
    mocks.getZephyrConfig.mockReturnValue({});
    mocks.getPackageJson.mockResolvedValue({ name: 'app', version: '1.0.0' });
    mocks.getGitInfo.mockResolvedValue({
      app: { org: 'org', project: 'project' },
      git: { name: 'Developer', email: 'developer@example.com', branch: 'main' },
    });

    mocks.getApplicationConfiguration.mockRejectedValueOnce(configFailure);
    mocks.getBuildId.mockResolvedValueOnce('unused-build-id');
    await expect(
      ZephyrEngine.create({ builder: 'vite', context: '/workspace/app' })
    ).rejects.toBe(configFailure);
    expect(configFailure).toMatchObject({
      code: 'ZE20014',
      operation: 'get-application-config',
      reason: 'ZE10022',
    });

    mocks.getApplicationConfiguration.mockResolvedValueOnce(appConfig());
    mocks.getBuildId.mockRejectedValueOnce(buildIdFailure);
    await expect(
      ZephyrEngine.create({ builder: 'vite', context: '/workspace/app' })
    ).rejects.toBe(buildIdFailure);
    expect(buildIdFailure).toMatchObject({
      code: 'ZE10019',
      operation: 'create-build-id',
      reason: 'ZE40035',
    });
  });

  it('reports active ownership until the generation is rolled back', () => {
    const value = engine();
    value.build_start_time = null;
    value.build_id = null;
    value.snapshotId = null;
    expect(value.hasActiveBuild).toBe(false);

    value.build_start_time = Date.now();
    expect(value.hasActiveBuild).toBe(true);
    value.build_failed();
    expect(value.hasActiveBuild).toBe(false);
  });

  it('handles an early deferred-create rejection until a later hook awaits it', async () => {
    const createFailure = new Error('engine initialization failed');
    const create = rs.spyOn(ZephyrEngine, 'create').mockRejectedValueOnce(createFailure);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const { zephyr_engine_defer, zephyr_defer_create } = ZephyrEngine.defer_create();
      zephyr_defer_create({ builder: 'vite', context: '/project' });

      // Model the gap between an early config hook and a later output hook.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      await expect(zephyr_engine_defer).rejects.toBe(createFailure);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      create.mockRestore();
    }
  });

  it('creates only one engine across repeated reusable-plugin initialization hooks', async () => {
    const createdEngine = engine();
    const create = rs.spyOn(ZephyrEngine, 'create').mockResolvedValueOnce(createdEngine);

    try {
      const { zephyr_engine_defer, zephyr_defer_create } = ZephyrEngine.defer_create();
      const options = { builder: 'rollup' as const, context: '/project' };
      zephyr_defer_create(options);
      zephyr_defer_create(options);

      await expect(zephyr_engine_defer).resolves.toBe(createdEngine);
      expect(create).toHaveBeenCalledTimes(1);
    } finally {
      create.mockRestore();
    }
  });

  it('rejects logger initialization instead of leaving awaiters pending', async () => {
    const value = engine();
    const buildIdFailure = new Error('build ID unavailable');
    mocks.getBuildId
      .mockRejectedValueOnce(buildIdFailure)
      .mockResolvedValueOnce('retry-build-id');

    const firstStart = value.start_new_build();
    const failedLogger = value.logger;

    await expect(firstStart).rejects.toBe(buildIdFailure);
    await expect(failedLogger).rejects.toBe(buildIdFailure);
    expect(value.build_id).toBeNull();
    expect(value.snapshotId).toBeNull();
    expect(value.hash_list).toBeNull();

    await expect(value.start_new_build()).resolves.toBeUndefined();
    await expect(value.build_id).resolves.toBe('retry-build-id');
    await expect(value.logger).resolves.toBe(mocks.logEvent);
    expect(mocks.createLogger).toHaveBeenLastCalledWith(
      expect.objectContaining({ buildId: 'retry-build-id' })
    );
  });

  it('clears file refusals before a watch build retries', async () => {
    const value = engine();
    mocks.getBuildId.mockResolvedValueOnce('first').mockResolvedValueOnce('retry');
    await value.start_new_build();
    value.skipped_files = [
      {
        path: 'app.js',
        provider: 'aws',
        target: 'primary',
        sizeBytes: 30_000_000,
        outcome: 'skipped_too_large',
      },
    ];
    await value.build_failed();
    await value.start_new_build();
    expect(value.skipped_files).toBeUndefined();
  });

  it('prevents a late hash-list result from contaminating a replacement build', async () => {
    const value = engine();
    const staleHashList = deferred<{ hash_set: Set<string> }>();
    const currentHashList = { hash_set: new Set(['current']) };
    mocks.getBuildId
      .mockResolvedValueOnce('failed-build-id')
      .mockResolvedValueOnce('current-build-id');
    mocks.getHashList
      .mockReturnValueOnce(staleHashList.promise)
      .mockResolvedValueOnce(currentHashList);

    await value.start_new_build();
    value.build_failed();
    await value.start_new_build();
    staleHashList.resolve({ hash_set: new Set(['stale']) });
    await staleHashList.promise;
    await Promise.resolve();

    expect(value.resolved_hash_list).toBe(currentHashList);
    await expect(value.build_id).resolves.toBe('current-build-id');
  });

  it('rolls back a failed publication and retries with a fresh one-flight build', async () => {
    const value = engine();
    const failedHashes = { hash_set: new Set(['failed-hash']) };
    const retryHashes = { hash_set: new Set(['retry-hash']) };
    mocks.getBuildId
      .mockResolvedValueOnce('failed-build-id')
      .mockResolvedValueOnce('retry-build-id');
    mocks.getHashList
      .mockResolvedValueOnce(failedHashes)
      .mockResolvedValueOnce(retryHashes);
    await value.start_new_build();

    const publishFailure = new Error('production upload failed');
    const publishedBuildIds: string[] = [];
    const publishedSnapshotIds: string[] = [];
    const publish = rs.fn(async () => {
      const buildId = await value.build_id;
      const snapshotId = await value.snapshotId;
      publishedBuildIds.push(buildId as string);
      publishedSnapshotIds.push(snapshotId as string);
      if (publishedBuildIds.length === 1) {
        throw publishFailure;
      }
      return buildId as string;
    });
    const context = new ApplicationContext({
      applicationUid: value.application_uid,
      prepare: ({ generation }) =>
        generation === 0 ? undefined : value.start_new_build(),
      publish,
      finish: () => value.build_finished(),
      onFailure: () => value.build_failed(),
    });

    const failed = context.beginBuild({
      invocationId: 'watch',
      generation: 0,
      participants: [{ name: 'client' }],
    });
    failed.completeParticipant('client');
    const failedPublish = failed.publish();
    expect(failed.publish()).toBe(failedPublish);
    await expect(failedPublish).rejects.toBe(publishFailure);

    expect(value.build_id).toBeNull();
    expect(value.snapshotId).toBeNull();
    expect(value.hash_list).toBeNull();
    expect(value.resolved_hash_list).toBeNull();
    expect(value.snapshot_with_envs).toBeNull();
    expect(value.ze_env_vars).toBeNull();

    const retry = context.beginBuild({
      invocationId: 'watch',
      generation: 1,
      participants: [{ name: 'client' }],
    });
    retry.completeParticipant('client');
    const firstRetry = retry.publish();
    const secondRetry = retry.publish();
    expect(secondRetry).toBe(firstRetry);
    await expect(Promise.all([firstRetry, secondRetry])).resolves.toEqual([
      'retry-build-id',
      'retry-build-id',
    ]);

    expect(publish).toHaveBeenCalledTimes(2);
    expect(publishedBuildIds).toEqual(['failed-build-id', 'retry-build-id']);
    expect(publishedSnapshotIds[1]).toContain('retry-build-id');
    expect(mocks.createLogger).toHaveBeenCalledTimes(2);
    expect(value.build_id).toBeNull();
  });
});
