import { afterEach, describe, expect, it } from '@rstest/core';
import { Platform } from 'react-native';
import { getBundleCacheKey, getBundleCacheVariant } from '../src/cache-key';

describe('native bundle cache identity', () => {
  it('preserves Metro flags that change bundle content', () => {
    const entry = getBundleCacheKey(
      'https://edge.test/app.bundle?platform=ios&modulesOnly=false&runModule=true'
    );
    const split = getBundleCacheKey(
      'https://edge.test/app.bundle?platform=ios&modulesOnly=true&runModule=false'
    );

    expect(entry).not.toBe(split);
    expect(getBundleCacheVariant(entry)).not.toBe(getBundleCacheVariant(split));
  });

  it('canonicalizes ordering and removes only volatile cache busters', () => {
    expect(
      getBundleCacheKey(
        'https://edge.test/app.bundle?runModule=false&t=123&platform=android&modulesOnly=true'
      )
    ).toBe(
      getBundleCacheKey(
        'https://edge.test/app.bundle?modulesOnly=true&platform=android&runModule=false&t=999'
      )
    );
  });

  it('keeps platform variants isolated', () => {
    expect(getBundleCacheKey('https://edge.test/app.bundle?platform=ios')).not.toBe(
      getBundleCacheKey('https://edge.test/app.bundle?platform=android')
    );
  });
});

describe('release split bundle URLs across Metro versions', () => {
  const runningPlatform = Platform.OS;
  afterEach(() => {
    Platform.OS = runningPlatform;
  });

  // Metro 0.88 writes the platform into release split bundle paths; earlier versions don't.
  const metro088 = (platform: string) =>
    `https://edge.test/exposed/App.bundle?platform=${platform}&modulesOnly=true&runModule=false`;
  const beforeMetro088 =
    'https://edge.test/exposed/App.bundle?modulesOnly=true&runModule=false';

  it.each(['android', 'ios'])(
    'treats a split URL without platform as the running %s platform',
    (platform) => {
      Platform.OS = platform;

      expect(getBundleCacheKey(beforeMetro088)).toBe(
        getBundleCacheKey(metro088(platform))
      );
      expect(getBundleCacheVariant(beforeMetro088)).toBe(
        getBundleCacheVariant(metro088(platform))
      );
    }
  );

  it("keeps another platform's split URL apart", () => {
    Platform.OS = 'android';

    expect(getBundleCacheKey(metro088('ios'))).not.toBe(
      getBundleCacheKey(beforeMetro088)
    );
    expect(getBundleCacheKey(metro088('ios'))).not.toBe(
      getBundleCacheKey(metro088('android'))
    );
  });
});
