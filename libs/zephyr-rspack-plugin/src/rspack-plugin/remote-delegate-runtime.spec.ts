import { describe, expect, it, rs } from '@rstest/core';
import {
  createMfRuntimeCode,
  xpack_delegate_module_template,
} from 'zephyr-xpack-internal';

// Imports the built `zephyr-xpack-internal` package (the test task builds it first), so
// this covers transforms the library build applies to the serialized delegate template.
describe('Zephyr remote delegate from the built zephyr-xpack-internal', () => {
  it("loads a script remote through the host bundle's __webpack_require__.l", async () => {
    const code = createMfRuntimeCode(
      { builder: 'rspack' } as never,
      {
        application_uid: 'remote.project.org',
        remote_entry_url: 'https://remote.example/remoteEntry.js',
        default_url: 'https://remote.example/remoteEntry.js',
        name: 'remote',
        library_type: 'var',
      } as never,
      xpack_delegate_module_template
    );
    const container = { get: rs.fn(), init: rs.fn() };
    const runtimeWindow: Record<string, unknown> = {
      sessionStorage: { getItem: () => null },
    };
    const loadScript = rs.fn(
      (_url: string, done: () => void, _key: string, _chunkId: string) => {
        runtimeWindow['remote'] = container;
        done();
      }
    );

    const loaded = new Function(
      'window',
      '__webpack_require__',
      code.replace(/^promise /, 'return ')
    )(runtimeWindow, { l: loadScript }) as Promise<unknown>;

    await expect(loaded).resolves.toBe(container);
    expect(loadScript).toHaveBeenCalledWith(
      'https://remote.example/remoteEntry.js',
      expect.any(Function),
      'remote',
      'remote'
    );
  });
});
