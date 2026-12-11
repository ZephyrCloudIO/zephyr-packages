import { beforeEach, describe, expect, it, rs } from '@rstest/core';

const mocks = rs.hoisted(() => ({
  remotesLog: rs.fn(),
  iterate: rs.fn(),
  parseRemotes: rs.fn(),
  isLegacy: rs.fn(),
  insertRuntimePlugin: rs.fn(),
  createRuntimeCode: rs.fn(),
  normalizeAppName: rs.fn((name: string) => name),
}));

rs.mock('zephyr-agent', () => ({
  ze_log: { remotes: mocks.remotesLog },
}));

rs.mock('zephyr-edge-contract', () => ({
  normalize_app_name: mocks.normalizeAppName,
}));

rs.mock('./iterate-federated-remote-config', () => ({
  iterateFederatedRemoteConfig: mocks.iterate,
}));

rs.mock('./extract-federated-dependency-pairs', () => ({
  parseRemotesAsEntries: mocks.parseRemotes,
}));

rs.mock('./is-legacy-mf-plugin', () => ({
  isLegacyMFPlugin: mocks.isLegacy,
}));

rs.mock('./runtime-plugin-insert', () => ({
  runtimePluginInsert: mocks.insertRuntimePlugin,
}));

rs.mock('./index', () => ({
  createMfRuntimeCode: mocks.createRuntimeCode,
  xpack_delegate_module_template: rs.fn(),
}));

import { mutWebpackFederatedRemotesConfig } from './mut-webpack-federated-remotes-config';

function engine(target: 'web' | 'ios' | 'android') {
  return { env: { target }, builder: 'webpack' } as never;
}

const resolvedDependency = {
  name: 'shell',
  version: '1.0.0',
  application_uid: 'org.project.shell',
  remote_entry_url: 'https://edge.example.test/shell/remoteEntry.mjs',
  library_type: 'module',
};

describe('mutWebpackFederatedRemotesConfig', () => {
  beforeEach(() => {
    rs.clearAllMocks();
  });

  it.each(['web', 'ios', 'android'] as const)(
    'rewrites resolved remotes for %s builds',
    (target) => {
      const remotes = { shell: 'shell@https://origin.example.test/remoteEntry.mjs' };
      mocks.iterate.mockImplementation((_config, callback) => {
        callback({ remotes, library: { type: 'module' } }, {});
      });
      mocks.parseRemotes.mockReturnValue([
        ['shell', 'shell@https://origin.example.test/remoteEntry.mjs'],
      ]);
      mocks.isLegacy.mockReturnValue(true);
      mocks.createRuntimeCode.mockReturnValue(
        'shell@https://edge.example.test/shell/remoteEntry.mjs'
      );

      mutWebpackFederatedRemotesConfig(
        engine(target),
        { plugins: [] } as never,
        [resolvedDependency] as never
      );

      expect(remotes.shell).toBe('shell@https://edge.example.test/shell/remoteEntry.mjs');
    }
  );
});
