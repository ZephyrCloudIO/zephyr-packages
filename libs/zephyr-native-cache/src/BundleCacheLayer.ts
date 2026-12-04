import { CacheManager } from './CacheManager';
import { CacheEvents } from './events';
import NativeMFECache from './NativeMFECache';
import type {
  BundleMetadata,
  CacheStatusListener,
  CacheStatusSnapshot,
  CheckForUpdatesOptions,
  CheckForUpdatesResult,
  MFECacheConfig,
  UpdatePolicy,
  ZephyrVersionInfo,
} from './types';
import {
  ensureZephyrNativeCacheRefs,
  ensureZephyrRuntimeManifests,
} from './zephyr-global';
import { getBundleCacheKey } from './cache-key';
import { COLD_LOAD_VERSION_INFO_TIMEOUT_MS } from './version-info';
import type { ZephyrManifest, ZephyrRuntimeManifestEntry } from 'zephyr-edge-contract';

const LOG_PREFIX = '[MFE-Cache]';

interface ManifestSource {
  bundleManifestUrl: string;
  zephyrManifestUrl: string;
  extractHashes: (manifest: any, manifestUrl: string) => Map<string, string>;
  initialManifestPromise?: Promise<void>;
  // Bundle URL → hash from the last bundle manifest fully checked; reused while the
  // remote's zephyr-manifest.json ETag stays the same.
  lastHashes?: Map<string, string>;
}

export class BundleCacheLayer {
  private cacheManager: CacheManager | null = null;
  private initPromise: Promise<void> | null = null;
  private config: MFECacheConfig;

  // Bundle hash map: canonical content-sensitive bundle URL → expected hash
  // Shared via globalThis.__ZEPHYR__.runtime.nativeCache.refs.bundleHashes
  // for cross-instance access.
  private bundleHashMap: Record<string, string>;

  // Manifest sources for polling: manifestUrl → ManifestSource
  private manifestSources = new Map<string, ManifestSource>();

  // Runtime manifests shared via globalThis.__ZEPHYR__.runtime.manifests.
  private runtimeManifests: Record<string, ZephyrRuntimeManifestEntry>;

  // Inflight dedup: prevents concurrent downloads of the same bundle URL
  private inflightLoads = new Map<
    string,
    Promise<{ status: 'cache-hit' | 'downloaded' | 'skipped' }>
  >();

  // Bundles evaluated in this JS session: canonical bundle URL → hash. Only these can be
  // "updated"; prefetching a never-loaded bundle is not an update. `undefined` marks a
  // bundle evaluated through the network fallback, whose hash is not known yet.
  private loadedHashes = new Map<string, string | undefined>();

  // Polling state
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private isCheckingUpdates = false;
  private static DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  private static MANIFEST_FETCH_TIMEOUT_MS = 15_000;

  // Event emitter for cache lifecycle events
  readonly events = new CacheEvents();

  // Public status snapshot for UI/hooks/integration tooling
  private status: CacheStatusSnapshot;
  private statusListeners = new Set<CacheStatusListener>();

  constructor(config: MFECacheConfig = {}) {
    this.config = config;

    // Share bundleHashMap via Zephyr global namespace for cross-instance access.
    const nativeCacheRefs = ensureZephyrNativeCacheRefs();
    nativeCacheRefs.bundleHashes ??= {};
    this.bundleHashMap = nativeCacheRefs.bundleHashes;
    this.runtimeManifests = ensureZephyrRuntimeManifests();

    this.status = {
      remotes: {},
      pollingEnabled: false,
      pollIntervalMs:
        this.config.pollIntervalMs ?? BundleCacheLayer.DEFAULT_POLL_INTERVAL_MS,
      isPolling: false,
      lastPollAt: undefined,
      lastPollResult: undefined,
      pendingUpdates: [],
    };
  }

  // --- Registration (called by bundler integration layer) ---

  registerBundleHash(bundleUrl: string, hash: string): void {
    this.bundleHashMap[getBundleCacheKey(bundleUrl)] = hash;
  }

  registerManifestSource(
    manifestUrl: string,
    extractHashes: (manifest: any, manifestUrl: string) => Map<string, string>
  ): void {
    const existing = this.manifestSources.get(manifestUrl);
    const zephyrManifestUrl = this.toZephyrManifestUrl(manifestUrl);
    this.manifestSources.set(manifestUrl, {
      bundleManifestUrl: manifestUrl,
      zephyrManifestUrl,
      extractHashes,
      initialManifestPromise:
        existing?.initialManifestPromise ??
        this.initializeRuntimeManifest(zephyrManifestUrl),
      lastHashes: existing?.lastHashes,
    });
  }

  // --- Core loading ---

  /**
   * Load a bundle through the cache layer.
   *
   * - 'cache-hit': bundle loaded from disk cache (hash matched)
   * - 'downloaded': bundle freshly downloaded, verified, cached, and eval'd
   * - 'skipped': no expected hash, verification failed, or error — caller should fallback
   */
  async loadBundle(
    bundleUrl: string
  ): Promise<{ status: 'cache-hit' | 'downloaded' | 'skipped' }> {
    if (!NativeMFECache) return { status: 'skipped' };

    await this.ensureInitialized();

    const key = getBundleCacheKey(bundleUrl);

    // Deduplicate concurrent loads of the same bundle
    const inflight = this.inflightLoads.get(key);
    if (inflight) return inflight;

    const load = this.doLoadBundle(bundleUrl, key);
    this.inflightLoads.set(key, load);
    try {
      return await load;
    } finally {
      this.inflightLoads.delete(key);
    }
  }

  private async doLoadBundle(
    bundleUrl: string,
    bundleUrlNoQuery: string
  ): Promise<{ status: 'cache-hit' | 'downloaded' | 'skipped' }> {
    try {
      const expectedHash = this.bundleHashMap[bundleUrlNoQuery] as string | undefined;

      if (expectedHash) {
        return this.loadBundleWithVerification(bundleUrl, expectedHash);
      }

      // No hash — skip cache, fetch fresh. Serializer will compute hashes
      // for next load.
      console.info(`${LOG_PREFIX} skip (no hash): ${bundleUrlNoQuery}`);
      this.recordBundleLoad(
        bundleUrl,
        this.inferRemoteName(bundleUrl),
        'skipped',
        undefined,
        undefined
      );
      return { status: 'skipped' };
    } catch (cacheError) {
      console.warn(`${LOG_PREFIX} cache error, falling back to network:`, cacheError);
      this.recordBundleLoad(
        bundleUrl,
        this.inferRemoteName(bundleUrl),
        'skipped',
        undefined,
        undefined
      );
      return { status: 'skipped' };
    }
  }

  // --- Polling: manifest re-check and pre-download ---

  /**
   * Check all known manifests for updated bundles and pre-download them. Returns stats
   * about how many bundles were checked and updated.
   */
  async checkForUpdates(
    options: CheckForUpdatesOptions = {}
  ): Promise<CheckForUpdatesResult> {
    if (!NativeMFECache || this.isCheckingUpdates) {
      return { updated: 0, checked: 0, applied: false };
    }

    const policy: UpdatePolicy = options.policy ?? 'downloadOnly';
    this.isCheckingUpdates = true;
    this.status.isPolling = true;
    this.notifyStatusChange();
    this.events.emitPollStart();
    let updated = 0;
    let checked = 0;
    let applied = false;

    try {
      await this.ensureInitialized();

      if (!this.manifestSources.size) {
        return { updated: 0, checked: 0, applied: false };
      }

      for (const source of this.manifestSources.values()) {
        try {
          const result = await this.checkManifestSource(source);
          checked += result.checked;
          updated += result.updated;
        } catch (manifestError) {
          console.warn(
            `${LOG_PREFIX} manifest error for ${source.bundleManifestUrl}`,
            manifestError
          );
          // Non-critical: network error for this manifest, continue with others
        }
      }

      if (updated > 0 && policy === 'downloadAndApply') {
        // Clear pendingUpdates and notify BEFORE triggering the native reload.
        // NativeMFECache.restart() tears down the JS context, so any state
        // mutation or listener invocation after applyDownloadedUpdates() may
        // never run. Synchronous listeners observe the clean snapshot here.
        this.status.pendingUpdates = [];
        this.notifyStatusChange();
        applied = this.applyDownloadedUpdates();
      }
    } finally {
      this.isCheckingUpdates = false;
      this.status.isPolling = false;
      this.status.lastPollAt = Date.now();
      this.status.lastPollResult = { checked, updated };
      this.notifyStatusChange();
      this.events.emitPollComplete(checked, updated);
    }

    return { updated, checked, applied };
  }

  /**
   * Revalidate a remote's zephyr-manifest.json with `If-None-Match`. While its ETag is
   * unchanged the last checked bundle hashes still hold, so the bundle manifest is not
   * fetched again. The first check of a source, a changed ETag, or a missing validator
   * (no zephyr-manifest.json, no ETag) runs the full bundle manifest check.
   */
  private async checkManifestSource(
    source: ManifestSource
  ): Promise<{ checked: number; updated: number }> {
    await source.initialManifestPromise;

    const previous = this.runtimeManifests[source.zephyrManifestUrl];
    const resp = await this.fetchManifest(
      source.zephyrManifestUrl,
      previous ? { 'If-None-Match': previous.etag } : undefined
    );
    let next: ZephyrRuntimeManifestEntry | undefined;
    if (resp.status === 304) {
      next = previous;
    } else if (resp.ok) {
      const etag = this.getEtag(resp);
      next = etag ? await this.readRuntimeManifest(resp, etag) : undefined;
    } else {
      console.warn(
        `${LOG_PREFIX} runtime manifest fetch failed: ${source.zephyrManifestUrl} → HTTP ${resp.status}`
      );
    }

    if (source.lastHashes && next && next.etag === previous?.etag) {
      for (const [bundleUrl, hash] of source.lastHashes) {
        this.adoptFallbackBaseline(getBundleCacheKey(bundleUrl), hash);
      }
      return { checked: source.lastHashes.size, updated: 0 };
    }

    const result = await this.checkBundleManifest(source);
    if (!result) return { checked: 0, updated: 0 };
    if (next) this.runtimeManifests[source.zephyrManifestUrl] = next;
    return result;
  }

  /**
   * Fetch a remote's bundle manifest and pre-download every bundle whose hash changed.
   * Returns undefined when the manifest could not be fetched.
   */
  private async checkBundleManifest(
    source: ManifestSource
  ): Promise<{ checked: number; updated: number } | undefined> {
    const manifestUrl = source.bundleManifestUrl;
    const resp = await this.fetchManifest(manifestUrl);
    if (!resp.ok) {
      console.warn(
        `${LOG_PREFIX} manifest fetch failed: ${manifestUrl} → HTTP ${resp.status}`
      );
      return undefined;
    }
    const manifest = await resp.json();

    // Extract all bundle URLs (container + exposed + shared) from manifest
    const newHashes = source.extractHashes(manifest, manifestUrl);

    let checked = 0;
    let updated = 0;
    for (const [bundleUrl, newHash] of newHashes) {
      checked++;

      // Update hash map so subsequent loadBundle() calls use the latest hash.
      // loadBundle() uses the same canonical content-sensitive key.
      const key = getBundleCacheKey(bundleUrl);
      this.bundleHashMap[key] = newHash;
      this.adoptFallbackBaseline(key, newHash);

      const remoteName = this.inferRemoteName(bundleUrl);
      const didDownload = await this.cacheManager!.preDownloadBundle(bundleUrl, newHash);
      if (!didDownload) continue;

      const loadedHash = this.loadedHashes.get(key);
      if (loadedHash === undefined || loadedHash === newHash) {
        console.info(`${LOG_PREFIX} prefetched bundle: ${bundleUrl}`);
        continue;
      }

      updated++;
      console.info(`${LOG_PREFIX} update available: ${bundleUrl}`);
      this.events.emitUpdateAvailable(bundleUrl, remoteName, loadedHash, newHash);
      if (!this.status.pendingUpdates.includes(remoteName)) {
        this.status.pendingUpdates = [...this.status.pendingUpdates, remoteName];
        this.notifyStatusChange();
      }
      this.events.emitUpdateDownloaded(bundleUrl, remoteName, newHash);
    }

    // Bundles whose bytes didn't change may now belong to a newer version.
    this.applyRefreshedVersions(
      await this.cacheManager!.refreshVersions(
        manifestUrl,
        newHashes,
        source.extractHashes
      )
    );

    source.lastHashes = newHashes;
    return { checked, updated };
  }

  /**
   * A fallback-loaded bundle takes the first manifest hash seen as its baseline, so only
   * later changes count as updates.
   */
  private adoptFallbackBaseline(key: string, hash: string): void {
    if (this.loadedHashes.has(key) && this.loadedHashes.get(key) === undefined) {
      this.loadedHashes.set(key, hash);
    }
  }

  private async fetchManifest(
    url: string,
    headers?: Record<string, string>
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      BundleCacheLayer.MANIFEST_FETCH_TIMEOUT_MS
    );
    try {
      return await fetch(url, { headers, signal: controller.signal });
    } finally {
      clearTimeout(timeout);
    }
  }

  startPolling(intervalMs?: number): void {
    this.stopPolling();
    const configuredInterval =
      intervalMs ??
      this.config.pollIntervalMs ??
      BundleCacheLayer.DEFAULT_POLL_INTERVAL_MS;
    const interval =
      Number.isFinite(configuredInterval) && configuredInterval >= 1_000
        ? configuredInterval
        : BundleCacheLayer.DEFAULT_POLL_INTERVAL_MS;
    this.status.pollingEnabled = true;
    this.status.pollIntervalMs = interval;
    this.notifyStatusChange();
    this.pollTimer = setInterval(() => {
      this.checkForUpdates().catch(() => {});
    }, interval);
  }

  stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.status.pollingEnabled = false;
    this.status.isPolling = false;
    this.notifyStatusChange();
  }

  // --- Public API for UI layer ---

  async clearCache(): Promise<void> {
    await this.ensureInitialized();
    await this.cacheManager!.invalidateAllCaches();
  }

  getLoadedBundles(): BundleMetadata[] {
    return this.cacheManager?.getAllMetadata() ?? [];
  }

  getStatus(): CacheStatusSnapshot {
    const remotes = Object.fromEntries(
      Object.entries(this.status.remotes).map(([key, remote]) => [key, { ...remote }])
    );

    return {
      remotes,
      pollingEnabled: this.status.pollingEnabled,
      pollIntervalMs: this.status.pollIntervalMs,
      isPolling: this.status.isPolling,
      lastPollAt: this.status.lastPollAt,
      lastPollResult: this.status.lastPollResult
        ? { ...this.status.lastPollResult }
        : undefined,
      pendingUpdates: [...this.status.pendingUpdates],
    };
  }

  /**
   * Subscribe to status changes. The listener fires on every status mutation; it is NOT
   * invoked synchronously at subscribe time — call `getStatus()` yourself if you need the
   * current snapshot before the next change.
   */
  subscribeStatus(listener: CacheStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  // --- Private helpers ---

  private notifyStatusChange(): void {
    const snapshot = this.getStatus();
    for (const listener of this.statusListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        console.warn(`${LOG_PREFIX} status listener failed`, error);
      }
    }
  }

  private async initializeRuntimeManifest(zephyrManifestUrl: string): Promise<void> {
    if (this.runtimeManifests[zephyrManifestUrl]) return;

    try {
      const resp = await this.fetchManifest(zephyrManifestUrl);
      if (!resp.ok) return;
      const etag = this.getEtag(resp);
      if (etag) {
        const manifest = await this.readRuntimeManifest(resp, etag);
        if (manifest) {
          this.runtimeManifests[zephyrManifestUrl] = manifest;
        }
      }
    } catch {
      // Best-effort baseline. Polling will retry later without invalidating caches.
    }
  }

  private async readRuntimeManifest(
    resp: Response,
    etag: string
  ): Promise<ZephyrRuntimeManifestEntry | undefined> {
    try {
      const manifest = (await resp.json()) as ZephyrManifest;
      return { etag, manifest };
    } catch {
      return undefined;
    }
  }

  private getEtag(resp: Response): string | undefined {
    return resp.headers.get('ETag') ?? resp.headers.get('etag') ?? undefined;
  }

  // Parsed by hand: React Native's URL polyfill doesn't implement the setters.
  private toZephyrManifestUrl(manifestUrl: string): string {
    return manifestUrl.replace(/\/[^/?#]*(?:[?#].*)?$/, '/zephyr-manifest.json');
  }

  private recordBundleLoad(
    bundleUrl: string,
    remoteName: string,
    status: 'cache-hit' | 'downloaded' | 'skipped',
    hash: string | undefined,
    version: ZephyrVersionInfo | undefined
  ): void {
    this.status.remotes[remoteName] = {
      remoteName,
      bundleUrl,
      status,
      hash,
      version,
      loadedAt: Date.now(),
    };
    // 'skipped' bundles are still evaluated, through the network fallback in register.ts.
    if (status === 'skipped') {
      this.loadedHashes.set(getBundleCacheKey(bundleUrl), undefined);
    } else if (hash) {
      this.loadedHashes.set(getBundleCacheKey(bundleUrl), hash);
    }
    if (status === 'cache-hit' || status === 'downloaded') {
      this.status.pendingUpdates = this.status.pendingUpdates.filter(
        (name) => name !== remoteName
      );
    }
    this.notifyStatusChange();
    this.events.emitBundleLoad(bundleUrl, remoteName, status, hash);
  }

  /**
   * Relabeled bundles run the same bytes as before, so loaded entries with those bytes
   * take the new version right away.
   */
  private applyRefreshedVersions(relabeled: BundleMetadata[]): void {
    let changed = false;
    for (const meta of relabeled) {
      for (const entry of Object.values(this.status.remotes)) {
        if (
          entry.hash === meta.bundleHash &&
          getBundleCacheKey(entry.bundleUrl) === meta.bundleUrl
        ) {
          entry.version = meta.version;
          changed = true;
        }
      }
    }
    if (changed) this.notifyStatusChange();
  }

  private applyDownloadedUpdates(): boolean {
    if (!NativeMFECache) return false;
    try {
      // restart() reloads the JS context; control rarely returns here
      // before the runtime is torn down. The `true` return is informational
      // for synchronous callers — don't rely on observing it after a reload.
      NativeMFECache.restart();
      return true;
    } catch (error) {
      console.warn(`${LOG_PREFIX} failed to apply downloaded updates`, error);
      return false;
    }
  }

  private async loadBundleWithVerification(
    bundleUrl: string,
    expectedHash: string
  ): Promise<{ status: 'cache-hit' | 'downloaded' | 'skipped' }> {
    const cached = await this.cacheManager!.getCachedBundle(bundleUrl);

    const cacheValid =
      cached && cached.metadata.bundleHash && cached.metadata.bundleHash === expectedHash;

    if (cacheValid) {
      console.info(`${LOG_PREFIX} cache hit: ${getBundleCacheKey(bundleUrl)}`);
      this.cacheManager!.updateLastUsedAt(bundleUrl).catch(() => {});
      await this.evalFromFile(cached.filePath);
      this.recordBundleLoad(
        bundleUrl,
        this.inferRemoteName(bundleUrl),
        'cache-hit',
        expectedHash,
        cached.metadata.version
      );
      return { status: 'cache-hit' };
    }

    console.info(`${LOG_PREFIX} cache miss: ${getBundleCacheKey(bundleUrl)}`);
    const remoteName = this.inferRemoteName(bundleUrl);
    const destPath = await this.cacheManager!.getBundleDestPath(
      remoteName,
      bundleUrl,
      expectedHash
    );
    const downloaded = await this.cacheManager!.downloadVerifiedBundle(
      bundleUrl,
      destPath,
      expectedHash,
      COLD_LOAD_VERSION_INFO_TIMEOUT_MS
    );

    if (!downloaded) {
      this.recordBundleLoad(bundleUrl, remoteName, 'skipped', undefined, undefined);
      return { status: 'skipped' };
    }

    await this.cacheManager!.saveBundleToCache(remoteName, destPath, {
      bundleUrl,
      bundleHash: expectedHash,
      version: downloaded.version,
    });
    await this.evalFromFile(destPath);
    this.recordBundleLoad(
      bundleUrl,
      remoteName,
      'downloaded',
      expectedHash,
      downloaded.version
    );
    return { status: 'downloaded' };
  }

  private async ensureInitialized(): Promise<void> {
    if (this.cacheManager) return;
    if (!this.initPromise) {
      const initialization = (async () => {
        const { enablePolling, pollIntervalMs, ...cacheConfig } = this.config;
        const cm = new CacheManager(cacheConfig);
        await cm.initialize();
        this.cacheManager = cm;
      })();
      this.initPromise = initialization;
    }
    try {
      await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  /**
   * Read bundle file and eval its source code. All callers `await` this, so the microtask
   * gap from the async read is not user-visible.
   */
  private async evalFromFile(filePath: string): Promise<void> {
    const source = await NativeMFECache!.readFile(filePath, 'utf8');
    // eslint-disable-next-line no-eval
    eval(source);
  }

  /** Infer a remote name from a bundle URL for storage path generation */
  private inferRemoteName(url: string): string {
    try {
      const parsed = new URL(url);
      const pathParts = parsed.pathname.replace(/^\/+/, '').split('/');
      if (pathParts.length > 0) {
        pathParts[pathParts.length - 1] = pathParts[pathParts.length - 1]
          .split('.')[0]
          .split('?')[0];
      }
      return pathParts.join('/') || 'unknown';
    } catch {
      const last = url.split('/').pop() ?? 'unknown';
      return last.split('.')[0].split('?')[0];
    }
  }
}
