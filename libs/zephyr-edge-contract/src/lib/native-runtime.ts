/** Shell identity, stable across compatible remote releases. */
export interface NativeRuntimeTarget {
  schemaVersion: 1;
  shellApplicationUid: string;
  platform: 'ios' | 'android';
  /** V1- followed by a lowercase hexadecimal SHA-256 digest. */
  runtimeId: string;
}

/** Only the native and shared providers that the remote needs. */
export interface NativeRuntimeRequirements {
  modules: Record<string, string>;
  shared: Record<string, string>;
  capabilities: string[];
}

/** In mf-manifest.json as nativeRuntime, alongside nativeRequirements. */
export interface NativeRuntimeBinding {
  schemaVersion: 1;
  platform: 'ios' | 'android';
  requirementsDigest: string;
}

/** In the authenticated remote upload. Hash the final, uncompressed manifest bytes. */
export interface NativeRuntimeEvidence extends NativeRuntimeBinding {
  requirements: NativeRuntimeRequirements;
  manifestDigest: string;
}

/** The immutable release selected for one runtime at an environment host. */
export interface NativeReleaseDescriptor extends NativeRuntimeTarget {
  applicationUid: string;
  environmentId: string;
  revision: number;
  snapshotId: string;
  manifestUrl: string;
  manifestDigest: string;
  requirementsDigest: string;
}
