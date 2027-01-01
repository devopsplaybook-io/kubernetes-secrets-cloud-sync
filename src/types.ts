/**
 * Shared types for kubernetes-secrets-cloud-sync
 */

/** A map of secret key-value pairs (plaintext) */
export type SecretData = Record<string, string>;

/** Result of fetching a secret from a cloud provider */
export interface SecretFetchResult {
  /** The cloud provider that provided this secret */
  provider: string;
  /** The secret name in the cloud provider */
  secretName: string;
  /** Key-value pairs from the secret */
  data: SecretData;
}

/** Parsed annotation entry from a namespace */
export interface AnnotationEntry {
  /** The cloud provider identifier (e.g., "alibaba-kms") */
  provider: string;
  /** List of secret names to sync from this provider */
  secretNames: string[];
}

/** Namespace sync request derived from annotations */
export interface NamespaceSyncRequest {
  /** The namespace name */
  namespace: string;
  /** Parsed annotation entries */
  annotations: AnnotationEntry[];
  /**
   * Providers permitted in this namespace by the reserved allow-list
   * annotation. `undefined` = no restriction, `[]` = deny every source.
   */
  allowedSources?: string[];
}

/** Structured outcome of one full sync cycle. */
export interface SyncRunResult {
  /** Annotated namespaces found (0 when listing failed) */
  namespaces: number;
  /** Unique (provider, secret) pairs scheduled for fetch this cycle (denominator of succeededSecrets) */
  secrets: number;
  /** Unique (provider, secret) pairs referenced by annotations, scheduled or not */
  requestedSecrets: number;
  /** Requested pairs never scheduled (unknown/unavailable/disallowed provider, over-limit annotation, or name collision) */
  skippedSecrets: number;
  /** Unique (provider, secret) pairs fetched successfully */
  succeededSecrets: number;
  /** Failed list/fetch/write/cleanup operations */
  errors: number;
  /** Namespaces with at least one failed fetch, write or collision */
  failedNamespaces: string[];
  /** Whether the namespace listing call succeeded */
  namespaceListSucceeded: boolean;
  /** Providers referenced by annotations with no registered source */
  unknownProviders: string[];
  /** Providers that are registered but report isAvailable() === false */
  unavailableProviders: string[];
  /** Providers referenced by annotations but rejected by the namespace allow-list */
  disallowedProviders: string[];
  /** Whether orphan cleanup stopped early (deletion threshold or deadline) */
  cleanupAborted: boolean;
  /** Whether the cycle deadline aborted the run */
  deadlineExceeded: boolean;
  /** Cycle duration in milliseconds */
  durationMs: number;
}
