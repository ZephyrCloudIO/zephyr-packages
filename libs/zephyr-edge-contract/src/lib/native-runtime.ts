/** The runtime served by the shell, not a hash of the independently built remote. */
export interface NativeRuntimeTarget {
  schemaVersion: 1;
  shellApplicationUid: string;
  platform: 'ios' | 'android';
  /** V1- followed by a lowercase hexadecimal SHA-256 digest. */
  runtimeId: string;
}

/** In mf-manifest.json. The full inventory remains on the builder. */
export interface NativeRuntimeBinding extends NativeRuntimeTarget {
  requirementsDigest: string;
}

/** In the authenticated remote upload. Hash the final, uncompressed manifest bytes. */
export interface NativeRuntimeEvidence extends NativeRuntimeBinding {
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
}
