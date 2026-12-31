/*
 * The permission-profile denial and deploy approval contract of the Zephyr API, copied
 * by hand from its OpenAPI components of the same names. Ids are uuids, except
 * `IgnoredEnv.id`; TypeScript cannot say so, so readers check them at runtime
 * (zephyr-agent `deploy-denied`, `deploy-pending`).
 *
 * TODO(ZephyrCloudIO/zephyr-cloud-io#4591): generate these types from, or check them
 * against, the API's OpenAPI document at build time.
 */

/** A uuid and a display name. */
export interface NamedRef {
  id: string;
  name: string;
}

/** An environment the caller may not change: OpenAPI `DeniedEnvironment`. */
export interface DeniedEnvironment {
  environment: NamedRef & {
    type: 'production' | 'staging' | 'testing' | 'development' | 'other';
  };
  /**
   * Null when no profile exists yet, when the profile changed after the check, or when
   * the details of the environment could not be read.
   */
  profile: NamedRef | null;
  /**
   * Profile role the caller needs: `member` deploys, `maintainer` also changes settings
   * and deletes.
   */
  requiredRole: 'member' | 'maintainer';
  reason:
    | 'no_seat'
    | 'no_grant'
    | 'no_app_edit_role'
    | 'maintainer_required'
    | 'org_admin_required';
  /**
   * Up to 3 org owners and admins to ask for access. Do not read `name`.
   *
   * TODO(ZephyrCloudIO/zephyr-cloud-io#4857): remove `name` when the 403 body drops it.
   */
  contacts: { id: string; name?: string }[];
  /** Org owners and admins beyond `contacts`; never negative. */
  moreContacts: number;
  /** Set when the environment follows a tag the write moves. */
  viaTag?: NamedRef;
}

/**
 * A denied environment in the upload response: OpenAPI `UploadDeniedEnvironment`.
 * Contacts are ids only, because CI logs can be public.
 */
export type UploadDeniedEnvironment = Omit<DeniedEnvironment, 'contacts'> & {
  contacts: { id: string }[];
};

/** A version of the application, by id and version name. */
export interface VersionRef {
  id: string;
  name: string;
}

/** One approval or rejection of a deployment request: OpenAPI `DeploymentDecision`. */
export interface DeploymentDecision {
  /** Who decided, by id. */
  approver: { id: string };
  decision: 'approved' | 'rejected';
  comment: string | null;
  /** ISO 8601 date-time. */
  createdAt: string;
}

/**
 * A version change of an environment whose permission profile requires approval: OpenAPI
 * `DeploymentRequest`. The environment keeps its version until the request is approved.
 * Approvers are ids only, because CI logs can be public.
 */
export interface DeploymentRequest {
  id: string;
  /**
   * `pending` waits for approval. `approved`: the last approval landed and the
   * environment is moving. `executed`: the environment moved. `rejected`, `cancelled`
   * (see `cancelReason`) and `expired` are final.
   */
  status: 'pending' | 'approved' | 'executed' | 'rejected' | 'cancelled' | 'expired';
  /** Set only when `status` is `cancelled`. */
  cancelReason:
    | 'cancelled'
    | 'superseded'
    | 'target_changed'
    | 'requester_denied'
    | 'rule_removed'
    | null;
  /** Who asked for the change, by id. */
  requester: { id: string };
  /** `manual`: a deploy or promote. `upload`: a rule match. `tag_cascade`: a tag change. */
  trigger: 'manual' | 'upload' | 'tag_cascade';
  environment: NamedRef & {
    type: 'production' | 'staging' | 'testing' | 'development' | 'other';
  };
  /** The version the environment ran when the request was made; null when it ran none. */
  fromVersion: VersionRef | null;
  toVersion: VersionRef;
  /** The tag whose change cascaded to the environment; set only for `tag_cascade`. */
  viaTag: NamedRef | null;
  /** A positive integer, bounded by data the API owns. */
  requiredApprovals: number;
  /** Approvals and rejections, oldest first. */
  decisions: DeploymentDecision[];
  /** ISO 8601 date-times. */
  createdAt: string;
  expiresAt: string;
  /** Dashboard page of the environment, where the request is approved; null when unknown. */
  url: string | null;
  /**
   * Up to 3 profile Maintainers who can approve, never the requester. Empty when nobody
   * else can approve. Null when they could not be read: unknown, not nobody.
   */
  approvers: { id: string }[] | null;
  /** Approvers beyond `approvers`; null when `approvers` is null. */
  moreApprovers: number | null;
}

/**
 * What an upload did with the app's tags and environments: OpenAPI `PublishOutcome`.
 * Present only while permission profiles are enforced for the org.
 */
export interface PublishOutcome {
  /**
   * `denied`: the version is kept and no tag or environment of the app moved. `deployed`:
   * nothing was denied, also when some environments wait for approval (`pending`).
   */
  result: 'deployed' | 'denied';
  /** `snapshotId` is the edge snapshot key, not a uuid. */
  version: { id: string; snapshotId: string };
  /**
   * Each denied environment. An entry whose details could not be read is minimal (no
   * profile, `no_grant`, no contacts), and an environment with a non-uuid id is left out,
   * so decide from `result` and name the environments from `ignoredEnvs`.
   */
  denied: UploadDeniedEnvironment[];
  /**
   * Each matched environment whose profile requires approval: it did not move, and this
   * request waits for a profile Maintainer. Absent from an older API, and empty while
   * approvals are off for the org or when `result` is `denied`.
   */
  pending?: DeploymentRequest[];
}

/**
 * 403 body of a write refused for an environment's permission profile.
 *
 * TODO(ZephyrCloudIO/zephyr-cloud-io#4543): the body becomes RFC 9457 Problem Details
 * with `environments` as an extension member; `code` and `message` stay for one contract
 * version, then go.
 */
export interface EnvironmentDeniedResponse {
  code: 'ENVIRONMENT_DENIED';
  message: string;
  environments: DeniedEnvironment[];
}

/** An environment an upload did not move: OpenAPI `IgnoredEnv`. */
export interface IgnoredEnv {
  /**
   * Usually a uuid. The API also lists an environment with a non-uuid id here (a
   * hand-seeded row), which it leaves out of `PublishOutcome.denied`, although its
   * OpenAPI says `format: uuid`.
   */
  id: string;
  name: string;
  /**
   * Set while permission profiles are enforced. `denied`: the uploader may not deploy to
   * it. `held`: allowed, but not moved because another environment was denied.
   */
  reason?: 'locked' | 'protected' | 'denied' | 'held';
}

/** Response of the gateway's `/build-stats`. */
export interface BuildStatsResponse {
  status: string;
  message?: string;
  /** Present on HTTP 202 with status `pending` when the gateway queued a retry. */
  publicationAttemptId?: string;
  /** Confirmed target URLs. */
  targets?: string[];
  outcome?: PublishOutcome;
  /** Environments the upload did not move. Sent with `outcome`. */
  ignoredEnvs?: IgnoredEnv[];
}
