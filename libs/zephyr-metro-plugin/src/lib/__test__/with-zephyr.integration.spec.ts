import { afterEach, beforeEach, describe, expect, it, rs } from '@rstest/core';

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Integration tests for withZephyr Metro configuration */

// Mock zephyr-agent - must be before imports
rs.mock('zephyr-agent', () => {
  // A fresh engine per create(), starting on the engine's own default target, so a
  // case cannot pass on the target an earlier case set.
  const createMockEngine = () => ({
    application_uid: 'testapp.project.org',
    env: { target: 'web' as string },
    build_id: Promise.resolve('build-id'),
    build_failed: rs.fn(),
    resolve_remote_dependencies: rs.fn().mockResolvedValue([
      {
        name: 'RemoteApp',
        version: 'latest',
        resolved_url: 'http://cdn.example.com/remote.js',
      },
    ]),
  });

  const mockZeLog = {
    config: rs.fn(),
    app: rs.fn(),
    error: rs.fn(),
    manifest: rs.fn(),
  };

  return {
    isZephyrDisabled: () => process.env['ZE_DISABLED'] === 'true',
    ze_log: mockZeLog,
    ZephyrEngine: {
      create: rs.fn().mockImplementation(async () => createMockEngine()),
    },
    ZephyrError: {
      format: rs.fn().mockImplementation((err) => String(err)),
    },
    ZeErrors: {
      ERR_UNKNOWN: 'ERR_UNKNOWN',
    },
    collectZEPublicVars: rs.fn().mockReturnValue({ ZE_PUBLIC_DEMO: 'build' }),
    createManifestContent: rs.fn().mockReturnValue(JSON.stringify({ version: '1.0.0' })),
    handleGlobalError: rs.fn().mockImplementation((error) => {
      mockZeLog.error(String(error));
    }),
    logFn: rs.fn(),
  };
});

// Mock fs for manifest and env transformer generation
rs.mock('fs', () => ({
  existsSync: rs.fn().mockReturnValue(true),
  mkdirSync: rs.fn(),
  readFileSync: rs.fn().mockReturnValue('// transformer'),
  writeFileSync: rs.fn(),
  renameSync: rs.fn(),
  promises: {
    writeFile: rs.fn().mockResolvedValue(undefined),
  },
}));

// Resolve the configured transformer and package version without a real project
rs.mock('module', () => ({
  createRequire: () =>
    Object.assign(() => ({ version: '0.0.0-test' }), {
      resolve: (id: string) => `/project/node_modules/${id}/index.js`,
    }),
}));

import fs from 'fs';
import path from 'path';
import { withZephyr, withZephyrMetro } from '../with-zephyr';

describe('withZephyr integration', () => {
  // Sample Metro config
  const baseMetroConfig: any = {
    projectRoot: '/project',
    transformer: {
      babelTransformerPath: 'metro-react-native-babel-transformer',
    },
    resolver: {
      resolverMainFields: ['react-native', 'browser', 'main'],
    },
    server: {},
  };

  beforeEach(() => {
    rs.clearAllMocks();
    // Most cases run inside a Zephyr bundle command, as the command wrapper sets up.
    global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'ios' };
  });

  afterEach(() => {
    delete global.__ZEPHYR_METRO_BUNDLE_COMMAND__;
    delete global.__ZEPHYR_METRO_CONFIGURED_TARGET__;
    delete global.__ZEPHYR_METRO_RUNTIME_MANIFEST__;
    delete global.__ZEPHYR_METRO_ENV_REWRITE__;
  });

  describe('target platform', () => {
    const engineTargets = async () => {
      const { ZephyrEngine } = await import('zephyr-agent');
      return Promise.all(
        rs
          .mocked(ZephyrEngine.create)
          .mock.results.map(async (result) => (await result.value).env.target)
      );
    };

    it('outside a Zephyr bundle command without a target, only compiles ZE_PUBLIC_* reads to build-time values', async () => {
      delete global.__ZEPHYR_METRO_BUNDLE_COMMAND__;
      const { ZephyrEngine, ze_log, logFn } = await import('zephyr-agent');
      const config = structuredClone(baseMetroConfig);

      const result = await withZephyr({
        name: 'TestApp',
        remotes: { RemoteApp: 'RemoteApp@http://localhost:9000/remoteEntry.js' },
        runtimeManifest: '@production-${target}',
      })(config);

      // No engine means no auth, application config, build id or remote resolution.
      expect(ZephyrEngine.create).not.toHaveBeenCalled();
      expect(fs.promises.writeFile).not.toHaveBeenCalled();
      expect(logFn).not.toHaveBeenCalled();
      expect(ze_log.config).toHaveBeenCalledWith(
        expect.stringContaining('Zephyr is not configured')
      );
      expect(result).toEqual({
        ...baseMetroConfig,
        transformer: { babelTransformerPath: expect.any(String) },
      });
      expect(path.dirname(String(result.transformer?.babelTransformerPath))).toBe(
        path.join('/project', 'node_modules', '.zephyr-metro')
      );
      // The transformer gets the build-time values and no application UID, so reads
      // compile to those values (env-transformer.spec runs that through Metro).
      expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
      const source = String(rs.mocked(fs.writeFileSync).mock.calls[0]?.[1]);
      expect(source).toContain('"buildEnv":{"ZE_PUBLIC_DEMO":"build"}');
      expect(source).not.toContain('applicationUid');
      expect(global.__ZEPHYR_METRO_ENV_REWRITE__).toBeUndefined();
      expect(global.__ZEPHYR_METRO_RUNTIME_MANIFEST__).toBeUndefined();
      expect(global.__ZEPHYR_METRO_CONFIGURED_TARGET__).toBeNull();
    });

    it("targets the running command's platform without a target", async () => {
      global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'android' };

      await withZephyr({ name: 'TestApp' })(baseMetroConfig);

      expect(await engineTargets()).toEqual(['android']);
      expect(global.__ZEPHYR_METRO_CONFIGURED_TARGET__).toBe('android');
    });

    it('reads the platform when the config is evaluated, not when withZephyr() is called', async () => {
      delete global.__ZEPHYR_METRO_BUNDLE_COMMAND__;
      const enhancer = withZephyr({ name: 'TestApp' });

      // A function-exported metro.config.js: evaluated again by each command that loads it.
      global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'android' };
      await enhancer(baseMetroConfig);

      expect(await engineTargets()).toEqual(['android']);
    });

    it('keeps an explicit target outside a Zephyr bundle command', async () => {
      delete global.__ZEPHYR_METRO_BUNDLE_COMMAND__;

      await withZephyr({ name: 'TestApp', target: 'android' })(baseMetroConfig);

      expect(await engineTargets()).toEqual(['android']);
      expect(global.__ZEPHYR_METRO_CONFIGURED_TARGET__).toBe('android');
    });

    it("accepts an explicit target that matches the command's platform silently", async () => {
      global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'android' };
      const { logFn } = await import('zephyr-agent');

      await withZephyr({ name: 'TestApp', target: 'android' })(baseMetroConfig);

      expect(await engineTargets()).toEqual(['android']);
      expect(logFn).not.toHaveBeenCalled();
    });

    it("uses the command's platform over a differing target and warns once per command", async () => {
      const { logFn } = await import('zephyr-agent');
      const enhancer = withZephyr({ name: 'TestApp', target: 'ios' });

      // MF's bundle command evaluates a function-exported config a second time.
      global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'android' };
      await enhancer(baseMetroConfig);
      await enhancer(baseMetroConfig);

      expect(await engineTargets()).toEqual(['android', 'android']);
      expect(global.__ZEPHYR_METRO_CONFIGURED_TARGET__).toBe('android');
      expect(logFn).toHaveBeenCalledTimes(1);
      expect(logFn).toHaveBeenCalledWith(
        'warn',
        'withZephyr({ target: "ios" }) differs from the Zephyr bundle command\'s --platform "android"; configuring Metro for "android". Remove `target` from withZephyr(): it follows --platform.'
      );

      // The next command reports it again.
      global.__ZEPHYR_METRO_BUNDLE_COMMAND__ = { platform: 'android' };
      await enhancer(baseMetroConfig);
      expect(logFn).toHaveBeenCalledTimes(2);
    });
  });

  describe('ZE_DISABLED=true', () => {
    afterEach(() => {
      delete process.env['ZE_DISABLED'];
    });

    it('returns the Metro config untouched without creating an engine', async () => {
      process.env['ZE_DISABLED'] = 'true';
      const { ZephyrEngine, ze_log } = await import('zephyr-agent');
      const config = structuredClone(baseMetroConfig);

      const result = await withZephyr({ name: 'TestApp' })(config);

      expect(result).toBe(config);
      expect(result).toEqual(baseMetroConfig);
      expect(ZephyrEngine.create).not.toHaveBeenCalled();
      expect(ze_log.app).not.toHaveBeenCalled();
    });

    it('still rejects an unsupported target first', () => {
      process.env['ZE_DISABLED'] = 'true';

      expect(() => withZephyr({ target: 'tap-app' as never })).toThrow(
        'must be "ios" or "android"; received "tap-app".'
      );
    });

    it('configures Zephyr again once the variable is not "true"', async () => {
      process.env['ZE_DISABLED'] = 'false';
      const { ZephyrEngine } = await import('zephyr-agent');

      await withZephyr({ name: 'TestApp' })(baseMetroConfig);

      expect(ZephyrEngine.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('config transformation', () => {
    it('rejects tap-app before initializing the Metro engine', async () => {
      const { ZephyrEngine } = await import('zephyr-agent');

      expect(() => withZephyr({ target: 'tap-app' as never })).toThrow(
        'must be "ios" or "android"; received "tap-app".'
      );
      expect(ZephyrEngine.create).not.toHaveBeenCalled();
    });

    it('should return enhanced Metro config', async () => {
      const { ze_log } = await import('zephyr-agent');
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      expect(result).toBeDefined();
      expect(result.resolver).toBeDefined();
      expect(result.server).toBeDefined();
      expect(ze_log.app).toHaveBeenCalledWith(
        'Zephyr Metro configured; no artifacts were uploaded'
      );
    });

    it('should add zephyr to resolver main fields', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      expect(result.resolver?.resolverMainFields).toContain('zephyr');
    });

    it('should preserve existing resolver main fields', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      expect(result.resolver?.resolverMainFields).toContain('react-native');
      expect(result.resolver?.resolverMainFields).toContain('browser');
      expect(result.resolver?.resolverMainFields).toContain('main');
    });

    it('should add server middleware enhancement', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      expect(result.server?.enhanceMiddleware).toBeDefined();
      expect(typeof result.server?.enhanceMiddleware).toBe('function');
    });

    it('installs the env transformer wrapping the configured one', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      const transformerPath = String(result.transformer?.babelTransformerPath);
      expect(path.dirname(transformerPath)).toBe(
        path.join('/project', 'node_modules', '.zephyr-metro')
      );
      expect(path.basename(transformerPath)).toMatch(
        /^env-transformer-[0-9a-f]{16}\.js$/
      );
      const source = String(rs.mocked(fs.writeFileSync).mock.calls[0]?.[1]);
      expect(source).toContain(
        '"originalTransformerPath":"/project/node_modules/metro-react-native-babel-transformer/index.js"'
      );
      expect(source).toContain('"applicationUid":"testapp.project.org"');
      expect(global.__ZEPHYR_METRO_ENV_REWRITE__).toBe('testapp.project.org');
    });
  });

  describe('manifest endpoint middleware', () => {
    it('should serve manifest at default path', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      const mockReq = { url: '/zephyr-manifest.json' };
      const mockRes = {
        setHeader: rs.fn(),
        end: rs.fn(),
      };
      const mockNext = rs.fn();
      const mockMiddleware = rs.fn();

      result.server?.enhanceMiddleware?.(mockMiddleware, {})(mockReq, mockRes, mockNext);

      // Wait for async middleware to complete
      await new Promise(setImmediate);

      expect(mockRes.setHeader).toHaveBeenCalledWith('Content-Type', 'application/json');
      expect(mockRes.end).toHaveBeenCalled();
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should serve manifest at custom path', async () => {
      const enhancer = withZephyr({
        name: 'TestApp',
        manifestPath: '/custom-manifest.json',
      });
      const result = await enhancer(baseMetroConfig);

      const mockReq = { url: '/custom-manifest.json' };
      const mockRes = {
        setHeader: rs.fn(),
        end: rs.fn(),
      };
      const mockNext = rs.fn();
      const mockMiddleware = rs.fn();

      result.server?.enhanceMiddleware?.(mockMiddleware, {})(mockReq, mockRes, mockNext);

      // Wait for async middleware to complete
      await new Promise(setImmediate);

      expect(mockRes.end).toHaveBeenCalled();
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should pass through non-manifest requests', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      const mockReq = { url: '/some-other-endpoint' };
      const mockRes = {
        setHeader: rs.fn(),
        end: rs.fn(),
      };
      const mockNext = rs.fn();
      const mockMiddleware = rs.fn();

      result.server?.enhanceMiddleware?.(mockMiddleware, {})(mockReq, mockRes, mockNext);

      expect(mockMiddleware).toHaveBeenCalledWith(mockReq, mockRes, mockNext);
    });

    it('should handle query strings in manifest URL', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      const mockReq = { url: '/zephyr-manifest.json?cacheBust=123' };
      const mockRes = {
        setHeader: rs.fn(),
        end: rs.fn(),
      };
      const mockNext = rs.fn();
      const mockMiddleware = rs.fn();

      result.server?.enhanceMiddleware?.(mockMiddleware, {})(mockReq, mockRes, mockNext);

      // Wait for async middleware to complete
      await new Promise(setImmediate);

      expect(mockRes.end).toHaveBeenCalled();
    });

    it('should set no-cache header for manifest', async () => {
      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      const mockReq = { url: '/zephyr-manifest.json' };
      const mockRes = {
        setHeader: rs.fn(),
        end: rs.fn(),
      };
      const mockNext = rs.fn();
      const mockMiddleware = rs.fn();

      result.server?.enhanceMiddleware?.(mockMiddleware, {})(mockReq, mockRes, mockNext);

      // Wait for async middleware to complete
      await new Promise(setImmediate);

      expect(mockRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    });
  });

  describe('error handling', () => {
    it('keeps ZE_PUBLIC_* reads at build-time values when Zephyr cannot be configured', async () => {
      const { ZephyrEngine, ze_log } = await import('zephyr-agent');
      ZephyrEngine.create.mockRejectedValueOnce(new Error('Engine init failed'));

      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(baseMetroConfig);

      expect(ze_log.error).toHaveBeenCalled();
      // Only the build-time env rewrite: no resolver or middleware changes, no UID.
      expect(result).toEqual({
        ...baseMetroConfig,
        transformer: { babelTransformerPath: expect.any(String) },
      });
      const source = String(rs.mocked(fs.writeFileSync).mock.calls[0]?.[1]);
      expect(source).toContain('"buildEnv":{"ZE_PUBLIC_DEMO":"build"}');
      expect(source).not.toContain('applicationUid');
      expect(fs.promises.writeFile).not.toHaveBeenCalled();
    });
  });

  describe('legacy export', () => {
    it('should export withZephyrMetro as alias', () => {
      expect(withZephyrMetro).toBe(withZephyr);
    });
  });

  describe('ZephyrEngine initialization', () => {
    it('should create engine with metro builder', async () => {
      const { ZephyrEngine } = await import('zephyr-agent');

      const enhancer = withZephyr({ name: 'TestApp' });
      await enhancer(baseMetroConfig);

      expect(ZephyrEngine.create).toHaveBeenCalledWith({
        builder: 'metro',
        context: '/project',
      });
    });

    it('should use process.cwd when projectRoot not specified', async () => {
      const { ZephyrEngine } = await import('zephyr-agent');

      const configWithoutRoot = { ...baseMetroConfig, projectRoot: undefined };
      const enhancer = withZephyr({ name: 'TestApp' });
      await enhancer(configWithoutRoot);

      expect(ZephyrEngine.create).toHaveBeenCalledWith(
        expect.objectContaining({
          context: expect.any(String),
        })
      );
    });
  });

  describe('middleware chaining', () => {
    it('should chain with existing enhanceMiddleware', async () => {
      const existingMiddleware = rs.fn().mockReturnValue(rs.fn());
      const configWithMiddleware = {
        ...baseMetroConfig,
        server: {
          enhanceMiddleware: existingMiddleware,
        },
      };

      const enhancer = withZephyr({ name: 'TestApp' });
      const result = await enhancer(configWithMiddleware);

      const mockReq = { url: '/other-path' };
      const mockRes = {};
      const mockNext = rs.fn();

      result.server?.enhanceMiddleware?.(rs.fn(), {})(mockReq, mockRes, mockNext);

      expect(existingMiddleware).toHaveBeenCalled();
    });
  });
});
