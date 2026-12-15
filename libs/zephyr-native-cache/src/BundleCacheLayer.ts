import type { ZephyrNativeCacheRefs } from 'zephyr-edge-contract';
import { CacheManager } from './CacheManager';
import { CacheEvents } from './events';
import NativeMFECache from './NativeMFECache';
import type { BundleLoadEvent } from './events/types';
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
import { ensureZephyrNativeCacheRefs } from './zephyr-global';
import { getBundleCacheKey } from './cache-key';
import { COLD_LOAD_VERSION_INFO_TIMEOUT_MS } from './version-info';

const LOG_PREFIX = '[MFE-Cache]';

interface ManifestSource {
  extractHashes: (manifest: any, manifestUrl: string) => Map<string, string>;
  // Hashes of the last bundle manifest read (bundle URL → hash) and the
  // zephyr-manifest.json ETag they were read under; reused while that ETag holds.
  validated?: { etag: string; hashes: Map<string, string> };
  // The remote's zephyr-manifest.json answered without an ETag: stop asking.
  noValidator?: true;
}

type Selection = Parameters<
  NonNullable<ZephyrNativeCacheRefs['nativeSelection']>['install']
>[0];

export class BundleCacheLayer {
  private readonly selections = new Map<string, Selection>();
  private readonly bundles = new Map<string, Selection>();
  private readonly polling = new Map<Selection, Promise<boolean>>();

  installSelection(selection: Selection): void {
    if (this.selections.has(selection.name) || this.bundles.has(selection.namespace))
      throw new Error('Duplicate native remote: ' + selection.name);
    this.selections.set(selection.name, selection);
    this.bundles.set(selection.namespace, selection);
    if (this.status.pollingEnabled) void this.pollSelection(selection);
  }

  private pollSelection(selection: Selection): Promise<boolean> {
    const running = this.polling.get(selection);
    if (running) return running;
    const task = selection
      .poll()
      .then((updated) => {
        if (updated && !this.status.pendingUpdates.includes(selection.name)) {
          this.status.pendingUpdates = [...this.status.pendingUpdates, selection.name];
          this.notifyStatusChange();
        }
        return updated;
      })
      .catch((error) => {
        console.warn(LOG_PREFIX, 'Native update failed for ' + selection.name, error);
        return false;
      })
      .finally(() => this.polling.delete(selection));
    this.polling.set(selection, task);
    return task;
  }

  async confirmNativeRelease(name: string): Promise<void> {
    const selection = this.selections.get(name);
    if (!selection) throw new Error('Native remote is not running: ' + name);
    await selection.confirm();
  }

  loadSelectedBundle(url: string): Promise<void> | undefined {
    if (!this.selections.size) return undefined;
    const selected = this.bundles.get(url.split('/', 4)[3]);
    // load() also checks the complete pinned origin, namespace, revision and file.
    if (!selected) return Promise.reject(new Error('Unselected native bundle URL'));
    return selected.load(url);
  }

  private cacheManager: CacheManager | null = null;
  private initPromise: Promise<void> | null = null;
  private config: MFECacheConfig;

  // Bundle hash map: canonical content-sensitive bundle URL → expected hash
  // Shared via globalThis.__ZEPHYR__.runtime.nativeCache.refs.bundleHashes
  // for cross-instance access.
  private bundleHashMap: Record<string, string>;

  // Manifest sources for polling: manifestUrl → ManifestSource
  private manifestSources = new Map<string, ManifestSource>();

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
    if (existing) {
      existing.extractHashes = extractHashes;
      return;
    }
    this.manifestSources.set(manifestUrl, { extractHashes });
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

  /**
   * Reports a bundle loaded from the copy embedded in the app (`embedRemotes`), keyed
   * like the other statuses by the bundle URL path.
   */
  recordEmbeddedLoad(bundleUrl: string): void {
    this.recordBundleLoad(
      bundleUrl,
      this.inferRemoteName(bundleUrl),
      'embedded',
      undefined,
      undefined
    );
  }

  /** True when every bundle is cached at its hash. No bundles is not a cached version. */
  async hasCachedBundles(hashes: ReadonlyMap<string, string>): Promise<boolean> {
    if (!NativeMFECache || hashes.size === 0) return false;
    try {
      await this.ensureInitialized();
      for (const [bundleUrl, hash] of hashes) {
        const cached = await this.cacheManager!.getCachedBundle(bundleUrl);
        if (cached?.metadata.bundleHash !== hash) return false;
      }
      return true;
    } catch {
      return false;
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

      if (this.selections.size) {
        // Background checks cover only remotes requested in this session.
        const results = await Promise.all(
          Array.from(this.selections.values(), (selection) =>
            this.pollSelection(selection)
          )
        );
        checked = results.length;
        updated = results.filter(Boolean).length;
      } else {
        for (const [manifestUrl, source] of this.manifestSources) {
          try {
            const result = await this.checkManifestSource(manifestUrl, source);
            checked += result.checked;
            updated += result.updated;
          } catch (manifestError) {
            console.warn(
              `${LOG_PREFIX} manifest error for ${manifestUrl}`,
              manifestError
            );
            // Non-critical: network error for this manifest, continue with others
          }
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
   * Check one remote: pre-download the bundles missing from the cache and report those
   * that replace a loaded bundle.
   *
   * The remote's zephyr-manifest.json is revalidated with `If-None-Match` first. While
   * its ETag is unchanged the hashes of the last bundle manifest read still hold, so the
   * bundle manifest is not fetched again. Without a validator it is read on every check.
   */
  private async checkManifestSource(
    manifestUrl: string,
    source: ManifestSource
  ): Promise<{ checked: number; updated: number }> {
    const etag = await this.fetchValidator(manifestUrl, source);
    const validated =
      etag !== undefined && source.validated?.etag === etag
        ? source.validated
        : undefined;
    const fetched = validated
      ? undefined
      : await this.fetchBundleManifest(manifestUrl, source);
    const newHashes = validated?.hashes ?? fetched?.hashes;
    if (!newHashes) return { checked: 0, updated: 0 };

    let checked = 0;
    let updated = 0;
    for (const [bundleUrl, newHash] of newHashes) {
      checked++;

      // Update hash map so subsequent loadBundle() calls use the latest hash.
      // loadBundle() uses the same canonical content-sensitive key.
      const key = getBundleCacheKey(bundleUrl);
      this.bundleHashMap[key] = newHash;

      // A fallback-loaded bundle takes the first manifest hash seen as its
      // baseline, so only later changes count as updates.
      if (this.loadedHashes.has(key) && this.loadedHashes.get(key) === undefined) {
        this.loadedHashes.set(key, newHash);
      }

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

    if (fetched) {
      // Its bundles are cached now: with embedRemotes, a launch without network uses
      // them instead of the copy embedded in the app.
      globalThis.__ZEPHYR__?.runtime?.embeddedRemotes?.persistManifest?.(
        manifestUrl,
        fetched.manifest
      );

      // Bundles whose bytes didn't change may now belong to a newer version.
      this.applyRefreshedVersions(
        await this.cacheManager!.refreshVersions(
          manifestUrl,
          newHashes,
          source.extractHashes
        )
      );
      source.validated = etag === undefined ? undefined : { etag, hashes: newHashes };
    }

    return { checked, updated };
  }

  /**
   * Current ETag of the remote's zephyr-manifest.json, or undefined when it can't serve
   * as a validator. A missing file or a response without an ETag settles that for the
   * session; a request that fails or answers with another error is tried again on the
   * next check.
   */
  private async fetchValidator(
    manifestUrl: string,
    source: ManifestSource
  ): Promise<string | undefined> {
    if (source.noValidator) return undefined;

    const known = source.validated?.etag;
    let resp: Response;
    try {
      resp = await this.fetchManifest(
        // Published next to the bundle manifest. Rewritten by hand: React Native's URL
        // polyfill doesn't implement the setters.
        manifestUrl.replace(/\/[^/?#]*(?:[?#].*)?$/, '/zephyr-manifest.json'),
        known ? { 'If-None-Match': known } : undefined
      );
    } catch {
      return undefined;
    }
    if (resp.status === 304) return known;
    if (!resp.ok && resp.status !== 404) return undefined;

    const etag = (resp.ok && resp.headers.get('ETag')) || undefined;
    if (!etag) source.noValidator = true;
    return etag;
  }

  /**
   * Read a remote's bundle manifest, with the hash of each bundle URL (container +
   * exposed + shared). Undefined when the manifest could not be fetched.
   */
  private async fetchBundleManifest(
    manifestUrl: string,
    source: ManifestSource
  ): Promise<{ manifest: unknown; hashes: Map<string, string> } | undefined> {
    const resp = await this.fetchManifest(manifestUrl);
    if (!resp.ok) {
      console.warn(
        `${LOG_PREFIX} manifest fetch failed: ${manifestUrl} → HTTP ${resp.status}`
      );
      return undefined;
    }
    const manifest: unknown = await resp.json();
    return { manifest, hashes: source.extractHashes(manifest, manifestUrl) };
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
    await Promise.all(
      Array.from(this.selections.values(), (selection) => selection.clear())
    );
    this.status.pendingUpdates = [];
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

  private recordBundleLoad(
    bundleUrl: string,
    remoteName: string,
    status: BundleLoadEvent['status'],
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
    // 'skipped' bundles are still evaluated, through the network fallback in register.ts,
    // and 'embedded' ones from the copy in the app; neither hash is known yet.
    if (status === 'skipped' || status === 'embedded') {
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
