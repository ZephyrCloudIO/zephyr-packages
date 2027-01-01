import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { logFn, ZeErrors, ZephyrError, type ZeResolvedDependency } from 'zephyr-agent';
import { jsLiteral, writeGeneratedModule } from './generated-module';

/** What the embedded-remotes runtime plugin knows about one embedded remote. */
export interface EmbeddedRemoteRuntime {
  /** Remote name as the app that declares it names it. */
  name: string;
  /**
   * Path segment of the remote's embedded URLs: its name, or name and manifest hash when
   * two embedded remotes share a name.
   */
  slug: string;
  /** Module Federation global name of the remote's container. */
  globalName: string;
  /** `mf-manifest.json` URL the build resolved. */
  manifestUrl: string;
  /** The manifest as downloaded at build time. */
  manifest: Record<string, unknown>;
  /** Manifest-relative file path → flat file name in the app binary root. */
  files: Record<string, string>;
}

/** A remote downloaded for embedding: its runtime description and its file contents. */
export interface DownloadedRemote {
  runtime: EmbeddedRemoteRuntime;
  files: Array<{ fileName: string; content: Buffer }>;
}

type Bundler = 'metro' | 'repack';

/** A remote to embed: one the host declares, or one an embedded remote declares. */
interface RemoteToEmbed {
  name: string;
  manifestUrl: string;
  /** Name of the embedded remote that declares it; undefined for the host's own. */
  via?: string;
}

const FETCH_TIMEOUT_MS = 60_000;

/** One remote cannot be embedded. The host's own remotes turn it into ERR_EMBED_REMOTES. */
class EmbedFailure extends Error {}

function fail(detail: string): never {
  throw new EmbedFailure(detail);
}

function toBuildError(error: unknown): unknown {
  return error instanceof EmbedFailure
    ? new ZephyrError(ZeErrors.ERR_EMBED_REMOTES, { detail: error.message })
    : error;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Same as the env runtime plugin: entries may carry a `name@` prefix. */
function stripRemoteNamePrefix(entry: string): string {
  if (/^(?:https?:)?\/\//.test(entry)) return entry;
  const absoluteUrlIndex = entry.search(/https?:\/\//);
  if (absoluteUrlIndex > 0) return entry.slice(absoluteUrlIndex);
  return entry.slice(entry.lastIndexOf('@') + 1);
}

function directoryOf(url: string): string {
  const bare = url.replace(/[?#].*$/, '');
  return bare.slice(0, bare.lastIndexOf('/') + 1);
}

const EMBEDDED_FILE_PREFIX = 'zephyr-remote-';

function digestOf(text: string, length = 16): string {
  return createHash('sha256').update(text).digest('hex').slice(0, length);
}

/**
 * File name in the app binary root: Re.Pack and the native reader look files up by name.
 * Keyed by manifest URL, so remotes that share a name at different levels stay apart.
 */
function embeddedFileName(manifestUrl: string, relativePath: string): string {
  const base = path.posix.basename(relativePath).replace(/[^A-Za-z0-9._-]/g, '_');
  return `${EMBEDDED_FILE_PREFIX}${digestOf(`${manifestUrl}\0${relativePath}`)}-${base}`;
}

/** Whether a file in a build output directory is an embedded remote file. */
export function isEmbeddedRemoteFile(filePath: string): boolean {
  return path.posix.basename(filePath).startsWith(EMBEDDED_FILE_PREFIX);
}

async function download(name: string, url: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`remote "${name}": GET ${url} failed: ${message}`);
  }
  if (!response.ok) {
    fail(`remote "${name}": GET ${url} returned HTTP ${response.status}`);
  }
  try {
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fail(`remote "${name}": GET ${url} failed: ${message}`);
  }
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function itemsOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function jsAssets(item: Record<string, unknown>): { sync: string[]; async: string[] } {
  const assets = item['assets'];
  const js = isRecord(assets) ? assets['js'] : undefined;
  return isRecord(js)
    ? { sync: stringsOf(js['sync']), async: stringsOf(js['async']) }
    : { sync: [], async: [] };
}

/** Manifest-relative paths of every file the remote's container and modules load. */
function manifestFiles(
  manifest: Record<string, unknown>,
  remoteEntry: Record<string, unknown>,
  bundler: Bundler
): string[] {
  const entryName = remoteEntry['name'] as string;
  const entryPath = typeof remoteEntry['path'] === 'string' ? remoteEntry['path'] : '';
  const files = [entryPath ? `${entryPath}/${entryName}` : entryName];
  const exposes = itemsOf(manifest['exposes']);
  const shared = itemsOf(manifest['shared']);

  if (bundler === 'metro') {
    // Production paths of zephyr-native-cache's resolveBundlePaths.
    for (const item of exposes) {
      if (typeof item['name'] === 'string') {
        files.push(`exposed/${item['name']}.bundle`);
      } else {
        files.push(...jsAssets(item).sync.map((p) => p.replace(/\.\w+$/, '.bundle')));
      }
    }
    for (const item of shared) {
      files.push(...jsAssets(item).sync.map((p) => p.replace(/\.\w+$/, '.bundle')));
    }
  } else {
    for (const item of [...exposes, ...shared]) {
      const { sync, async } = jsAssets(item);
      files.push(...sync, ...async);
    }
  }
  return [...new Set(files.map((file) => file.replace(/^(?:\.\/|\/)+/, '')))];
}

/** `mf-manifest.json` URL of a remote entry; Re.Pack also accepts a container URL. */
function manifestUrlOf(entry: string, bundler: Bundler): string | undefined {
  if (/\.json(?:[?#]|$)/.test(entry)) return entry;
  return bundler === 'repack' ? `${directoryOf(entry)}mf-manifest.json` : undefined;
}

function hostRemote(
  name: string,
  dependency: ZeResolvedDependency,
  bundler: Bundler
): RemoteToEmbed {
  const manifestUrl = dependency.manifest_url
    ? stripRemoteNamePrefix(dependency.manifest_url)
    : manifestUrlOf(stripRemoteNamePrefix(dependency.remote_entry_url), bundler);
  if (!manifestUrl) fail(`remote "${name}" has no mf-manifest.json URL`);
  return { name, manifestUrl };
}

/**
 * The remotes an embedded remote declares, from the `remotes` its `mf-manifest.json`
 * lists: the URLs its bundle requests at runtime. One listed without a manifest URL
 * cannot be embedded.
 */
function declaredRemotes(
  manifest: Record<string, unknown>,
  bundler: Bundler
): Array<{ name: string; manifestUrl: string | undefined }> {
  // Rspack lists one entry per module the remote consumes, so a remote repeats.
  const found = new Map<string, { name: string; manifestUrl: string | undefined }>();
  for (const item of itemsOf(manifest['remotes'])) {
    const container =
      typeof item['federationContainerName'] === 'string'
        ? item['federationContainerName']
        : '';
    const name = [item['alias'], container.split('@')[0]].find(
      (value): value is string => typeof value === 'string' && value !== ''
    );
    if (name === undefined) continue;
    // Metro lists the URL in `federationContainerName` (`name@url`), Rspack in `entry`.
    const entry = [item['entry'], container]
      .map((value) => (typeof value === 'string' ? stripRemoteNamePrefix(value) : ''))
      .find((value) => /^https?:\/\//.test(value));
    const manifestUrl = entry === undefined ? undefined : manifestUrlOf(entry, bundler);
    found.set(`${name}\0${manifestUrl ?? ''}`, { name, manifestUrl });
  }
  return [...found.values()];
}

async function downloadRemote(
  remote: RemoteToEmbed,
  bundler: Bundler,
  expectedDigest?: string
): Promise<{ downloaded: DownloadedRemote; manifest: Record<string, unknown> }> {
  const { name, manifestUrl, via } = remote;
  const manifestBytes = await download(name, manifestUrl);
  if (
    expectedDigest &&
    createHash('sha256').update(manifestBytes).digest('hex') !== expectedDigest
  ) {
    fail('Native embedded remote manifest does not match the staged digest');
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    manifest = undefined;
  }
  const metaData = isRecord(manifest) ? manifest['metaData'] : undefined;
  const remoteEntry = isRecord(metaData) ? metaData['remoteEntry'] : undefined;
  if (
    !isRecord(manifest) ||
    !isRecord(metaData) ||
    !isRecord(remoteEntry) ||
    typeof remoteEntry['name'] !== 'string'
  ) {
    fail(`remote "${name}": ${manifestUrl} is not a Module Federation manifest`);
  }

  const publicPath = metaData['publicPath'];
  if (expectedDigest && publicPath !== 'auto')
    fail('Native embedded manifest must use an automatic publicPath');
  const base =
    typeof publicPath === 'string' && /^https?:\/\//.test(publicPath)
      ? publicPath.replace(/\/*$/, '/')
      : directoryOf(manifestUrl);

  const relativePaths = manifestFiles(manifest, remoteEntry, bundler);
  const byBasename = new Map<string, string>();
  for (const relativePath of relativePaths) {
    if (relativePath.split('/').includes('..') || /^[a-z]+:/i.test(relativePath)) {
      fail(`remote "${name}": unsafe file path "${relativePath}" in manifest`);
    }
    if (bundler === 'repack') {
      const basename = path.posix.basename(relativePath);
      const other = byBasename.get(basename);
      if (other !== undefined) {
        fail(
          `remote "${name}": files "${other}" and "${relativePath}" share a name; Re.Pack loads remote files by name`
        );
      }
      byBasename.set(basename, relativePath);
    }
  }

  const files = await Promise.all(
    relativePaths.map(async (relativePath) => ({
      relativePath,
      fileName: embeddedFileName(manifestUrl, relativePath),
      content: await download(name, `${base}${relativePath}`),
    }))
  );

  const globalName =
    typeof metaData['globalName'] === 'string'
      ? metaData['globalName']
      : typeof manifest['name'] === 'string'
        ? manifest['name']
        : name;
  const bytes = files.reduce((total, file) => total + file.content.length, 0);
  logFn(
    'info',
    `Embedded remote "${name}"${via === undefined ? '' : ` (a remote of "${via}")`}: ${files.length} files, ${Math.round(bytes / 1024)} KB`
  );

  return {
    manifest,
    downloaded: {
      runtime: {
        name,
        slug: name,
        globalName,
        manifestUrl,
        manifest,
        files: Object.fromEntries(
          files.map((file) => [file.relativePath, file.fileName])
        ),
      },
      files: files.map(({ fileName, content }) => ({ fileName, content })),
    },
  };
}

export async function downloadNativeRemote(
  name: string,
  manifestUrl: string,
  manifestDigest: string
): Promise<DownloadedRemote> {
  const { downloaded } = await downloadRemote(
    { name, manifestUrl },
    'metro',
    manifestDigest
  );
  return downloaded;
}

/**
 * Downloads every declared remote, as the build resolved it, with the files its
 * `mf-manifest.json` lists. With `depth` above 1 it also downloads the remotes those
 * remotes declare, level by level. A remote reached twice (shared by two remotes, or in a
 * cycle) is downloaded once.
 *
 * A remote the host declares fails the build with ERR_EMBED_REMOTES naming it. A deeper
 * remote that cannot be embedded is skipped with a warning: the host's team may not
 * control it.
 */
export async function downloadEmbeddedRemotes(params: {
  declared: readonly string[];
  resolved: readonly ZeResolvedDependency[];
  exclude: readonly string[];
  depth: number;
  bundler: Bundler;
}): Promise<DownloadedRemote[]> {
  const { declared, resolved, exclude, depth, bundler } = params;
  /** Names of the remotes declared at the levels walked. */
  const declaredNames = new Set(declared);
  /** Manifest URLs downloaded, or tried. */
  const downloadedUrls = new Set<string>();
  const embedded: DownloadedRemote[] = [];

  const warnUnusedExcludes = (): void => {
    for (const name of exclude) {
      if (!declaredNames.has(name)) {
        logFn(
          'warn',
          depth === 1
            ? `embedRemotes.exclude: "${name}" is not a remote of this app`
            : `embedRemotes.exclude: "${name}" is not a remote of this app or of the remotes it embeds`
        );
      }
    }
  };
  // With one level every name is known now, and a failed remote must not hide a typo.
  if (depth === 1) warnUnusedExcludes();

  let level: RemoteToEmbed[];
  try {
    level = [...declaredNames]
      .filter((name) => !exclude.includes(name))
      .map((name) => {
        const dependency = resolved.find((candidate) => candidate.name === name);
        if (!dependency) {
          fail(
            `remote "${name}" did not resolve to a Zephyr deployment; fix it or add it to embedRemotes.exclude`
          );
        }
        return hostRemote(name, dependency, bundler);
      });
  } catch (error) {
    throw toBuildError(error);
  }

  for (let current = 1; level.length > 0; current += 1) {
    const pending = level.filter((remote) => {
      if (downloadedUrls.has(remote.manifestUrl)) return false;
      downloadedUrls.add(remote.manifestUrl);
      return true;
    });
    const results = await Promise.all(
      pending.map((remote) =>
        downloadRemote(remote, bundler).catch((error: unknown) => {
          if (remote.via === undefined || !(error instanceof EmbedFailure)) {
            throw toBuildError(error);
          }
          logFn(
            'warn',
            `embedRemotes: "${remote.name}" (a remote of "${remote.via}") is not embedded: ${error.message}`
          );
          return undefined;
        })
      )
    );

    const next: RemoteToEmbed[] = [];
    for (const result of results) {
      if (result === undefined) continue;
      embedded.push(result.downloaded);
      if (current >= depth) continue;
      const via = result.downloaded.runtime.name;
      for (const child of declaredRemotes(result.manifest, bundler)) {
        declaredNames.add(child.name);
        if (exclude.includes(child.name)) continue;
        if (child.manifestUrl === undefined) {
          logFn(
            'warn',
            `embedRemotes: "${child.name}" (a remote of "${via}") is not embedded: "${via}"'s mf-manifest.json lists no mf-manifest.json URL for it`
          );
          continue;
        }
        next.push({ name: child.name, manifestUrl: child.manifestUrl, via });
      }
    }
    level = next;
  }

  if (depth > 1) warnUnusedExcludes();

  // Embedded URLs name the remote; two remotes sharing a name also get their manifest hash.
  for (const { runtime } of embedded) {
    if (
      embedded.some(
        (other) => other.runtime !== runtime && other.runtime.name === runtime.name
      )
    ) {
      runtime.slug = `${runtime.name}~${digestOf(runtime.manifestUrl, 8)}`;
    }
  }
  return embedded;
}

/**
 * Writes the downloaded files, flat, into the directory the native build packages, and
 * removes the embedded files an earlier build left there.
 */
export function writeEmbeddedRemoteFiles(
  remotes: readonly DownloadedRemote[],
  destDir: string
): void {
  mkdirSync(destDir, { recursive: true });
  const written = new Set<string>();
  for (const remote of remotes) {
    for (const { fileName, content } of remote.files) {
      writeFileSync(path.join(destDir, fileName), content);
      written.add(fileName);
    }
  }
  for (const entry of readdirSync(destDir)) {
    if (isEmbeddedRemoteFile(entry) && !written.has(entry)) {
      rmSync(path.join(destDir, entry), { force: true });
    }
  }
  if (written.size > 0) {
    logFn('info', `Embedded remotes: ${written.size} files written to ${destDir}`);
  }
}

/**
 * Writes the MF runtime plugin module that binds the embedded remotes' manifests and file
 * names to the embedded-remotes runtime plugin, and returns its absolute path. `depth` is
 * the `embedRemotes.depth` the remotes were downloaded with.
 */
export function writeEmbeddedRemotesRuntimePlugin(
  outDir: string,
  remotes: readonly DownloadedRemote[],
  bundler: Bundler,
  depth: number
): string {
  // CJS build of src/runtime/embedded-remotes-plugin.ts (dist/lib → dist/runtime). An
  // absolute path, because under pnpm the app cannot resolve zephyr-native-internal.
  const runtimePath = path.join(__dirname, '..', 'runtime', 'embedded-remotes-plugin.js');
  const nested = `nested: ${depth > 1}`;
  const options =
    bundler === 'metro'
      ? `{ bundler: 'metro', ${nested} }`
      : `{ bundler: 'repack', ${nested}, getScriptManager: function () { return require('@callstack/repack/client').ScriptManager.shared; } }`;
  const source = `'use strict';\nvar createEmbeddedRemotesPlugin = require(${JSON.stringify(runtimePath)}).createEmbeddedRemotesPlugin;\nvar REMOTES = ${jsLiteral(remotes.map((remote) => remote.runtime))};\nmodule.exports = function zephyrEmbeddedRemotesPlugin() {\n  return createEmbeddedRemotesPlugin(REMOTES, ${options});\n};\n`;
  return writeGeneratedModule(outDir, 'embedded-remotes-plugin', source);
}
