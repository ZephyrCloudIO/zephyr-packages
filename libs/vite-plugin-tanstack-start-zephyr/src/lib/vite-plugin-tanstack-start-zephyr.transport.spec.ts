// BDD description (unit tests are generated from this description):
//
//   Scenario: the mocked agent keeps the real bundler target guard
//     Given the spec replaces zephyr-agent with a partial mock
//     Then assertZephyrBundlerBuildTarget is the real guard, so the plugin still rejects the worker target and unsupported targets while accepting web, ios and android
//
// The remaining scenarios are described by the test names in this file.
import { beforeEach, describe, expect, it, rs } from '@rstest/core';
import type * as ZephyrAgent from 'zephyr-agent';
import * as path from 'node:path';

const mocks = rs.hoisted(() => ({
  deferCreate: rs.fn(),
  zephyrDeferCreate: rs.fn(),
  buildAssetsMap: rs.fn(),
  loadTanStackOutput: rs.fn(),
  completeParticipant: rs.fn(),
  contribute: rs.fn(),
  completePostprocess: rs.fn(),
  publish: rs.fn(),
  uploadLog: rs.fn(),
}));

rs.mock('zephyr-agent', () => {
  class MockZephyrError extends Error {
    constructor(_code: unknown, options?: { message?: string }) {
      super(options?.message ?? String(_code));
    }
  }

  return {
    ApplicationContext: class {
      beginBuild() {
        return {
          completeParticipant: mocks.completeParticipant,
          contribute: mocks.contribute,
          completePostprocess: mocks.completePostprocess,
          publish: mocks.publish,
        };
      }
    },
    assertZephyrBundlerBuildTarget: (
      rs.requireActual('zephyr-agent') as typeof ZephyrAgent
    ).assertZephyrBundlerBuildTarget,
    buildAssetsMap: mocks.buildAssetsMap,
    handleGlobalError: rs.fn(),
    zeBuildDashData: rs.fn(),
    ZeErrors: { ERR_DEPLOY_LOCAL_BUILD: 'ERR_DEPLOY_LOCAL_BUILD' },
    isZephyrDisabled: () => false,
    ZephyrEngine: { defer_create: mocks.deferCreate },
    ZephyrError: MockZephyrError,
    ze_log: { init: rs.fn(), upload: mocks.uploadLog },
  };
});

rs.mock('./internal/extract/load-tanstack-output', () => ({
  loadTanStackOutput: mocks.loadTanStackOutput,
}));

import { withZephyr } from './vite-plugin-tanstack-start-zephyr';

describe('TanStack Start output transport', () => {
  beforeEach(() => {
    rs.clearAllMocks();
    mocks.deferCreate.mockReturnValue({
      zephyr_engine_defer: Promise.resolve({
        application_uid: 'org.project.tanstack',
        start_new_build: rs.fn(),
        upload_assets: rs.fn(),
        build_finished: rs.fn(),
        build_failed: rs.fn(),
      }),
      zephyr_defer_create: mocks.zephyrDeferCreate,
    });
    mocks.loadTanStackOutput.mockResolvedValue({});
    mocks.buildAssetsMap.mockReturnValue({
      asset: { path: 'server/index.js' },
    });
    mocks.publish.mockResolvedValue(undefined);
  });

  it('rejects the worker target with a ze-cli pointer through the real guard', () => {
    expect(() => withZephyr({ target: 'worker' as never })).toThrow(/ze-cli/);
    expect(() => withZephyr({ target: 'web' })).not.toThrow();
  });

  it('loads the final output tree from the resolved output directory', async () => {
    const plugin = withZephyr({ target: 'web' });
    (plugin.configResolved as (config: unknown) => void)({
      root: '/workspace/web-app',
    });

    await (plugin.buildApp as { handler: (builder: unknown) => Promise<void> }).handler({
      environments: {
        client: { isBuilt: true },
        server: { isBuilt: true },
      },
    });

    expect(mocks.loadTanStackOutput).toHaveBeenCalledWith(
      path.join('/workspace/web-app', 'dist')
    );
    // The same resolved promise represents a queued upload. The agent owns the outcome.
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(mocks.uploadLog).not.toHaveBeenCalledWith(
      expect.stringContaining('deployment successful')
    );
  });
});
