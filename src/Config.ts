import { ConfigOTelInterface } from "@devopsplaybook.io/otel-utils";
import * as fse from "fs-extra";
import { OTelLogger } from "./OTelContext";
import path from "path";

const logger = OTelLogger().createModuleLogger("config");

/**
 * Parse an integer from an env/config value and keep it inside [min, max].
 * Missing, non-numeric and below-minimum values fall back to `fallback`;
 * values above the maximum are clamped.
 */
export function parseBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || value === null || value === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return fallback;
  }
  if (parsed < min) {
    return fallback;
  }
  return Math.min(parsed, max);
}

export function validateAnnotationPrefix(value: unknown): string {
  const fail = (reason: string): never => {
    throw new Error(
      `Invalid ANNOTATION_PREFIX ${JSON.stringify(value)}: ${reason}`,
    );
  };
  if (typeof value !== "string") {
    return fail("must be a string");
  }
  if (value.length === 0) {
    return fail("must not be empty");
  }
  if (/\s/.test(value)) {
    return fail("must not contain whitespace");
  }
  if (value.length > 253) {
    return fail("must be at most 253 characters");
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    return fail("must not start or end with '/'");
  }
  const segments = value.split("/");
  if (segments.some((segment) => segment.length === 0)) {
    return fail("must not contain empty path segments");
  }
  const labelPattern = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
  for (const segment of segments) {
    for (const label of segment.split(".")) {
      if (label.length === 0) {
        return fail("must not contain empty labels");
      }
      if (!labelPattern.test(label)) {
        return fail(
          `invalid label "${label}": labels must be lowercase DNS labels (1-63 chars, alphanumeric start/end, hyphens allowed inside)`,
        );
      }
    }
  }
  return value;
}

/**
 * Declared defaults for every reload-managed field, shared by the class
 * initializers and `reload()` so construction and reload cannot diverge.
 */
const DEFAULTS = {
  LOG_LEVEL: "info",
  OPENTELEMETRY_COLLECTOR_HTTP_TRACES: "",
  OPENTELEMETRY_COLLECTOR_HTTP_METRICS: "",
  OPENTELEMETRY_COLLECTOR_HTTP_LOGS: "",
  OPENTELEMETRY_COLLECTOR_AWS: false,
  OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS: 60,
  OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS: 60,
  OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER: "",

  SYNC_CRON_SCHEDULE: "*/5 * * * *",
  JOB_MODE: false,
  ANNOTATION_PREFIX: "secrets.cloudsync.devopsplaybook.io",
  SECRET_NAME_PREFIX: "cloudsync-",
  DELETE_ORPHANED_SECRETS: false,
  ORPHAN_CLEANUP_DRY_RUN: false,
  ORPHAN_CLEANUP_MAX_DELETIONS: 50 as number | string,
  SYNC_FETCH_CONCURRENCY: 4,
  SYNC_WRITE_CONCURRENCY: 4,
  SYNC_FULL_VERIFY_EVERY_N_CYCLES: 0,
  SYNC_ALLOWED_PARTIAL_FAILURES: 0,
  SYNC_CYCLE_TIMEOUT_SECONDS: 300,
  SYNC_MAX_SECRETS_PER_ANNOTATION: 100 as number | string,
  SHUTDOWN_GRACE_PERIOD_SECONDS: 15,

  K8S_REQUEST_TIMEOUT_MS: 30000,
  K8S_RETRY_MAX_ATTEMPTS: 3,

  API_PORT: 8080,
  API_HOST: "127.0.0.1",
  API_AUTH_TOKEN: "",
  API_SYNC_MIN_INTERVAL_SECONDS: 10 as number | string,

  ALIBABA_KMS_REGION: "",
  ALIBABA_KMS_ACCESS_KEY_ID: "",
  ALIBABA_KMS_ACCESS_KEY_SECRET: "",
  ALIBABA_KMS_SECURITY_TOKEN: "",

  AWS_SECRETSMANAGER_REGION: "",
  AWS_SECRETSMANAGER_ACCESS_KEY_ID: "",
  AWS_SECRETSMANAGER_SECRET_ACCESS_KEY: "",
  AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS: 10000,
  AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS: 30000,

  RESTIC_REPOSITORY: "",
  RESTIC_PASSWORD: "",
  RESTIC_PATH: "",
  RESTIC_OPTIONS: "",
  RESTIC_HOST: "",
  RESTIC_TAG: "",
  RESTIC_SNAPSHOT_PATH: "",
  // Snapshots are produced when secrets are pushed, not on a schedule, so a
  // fixed freshness window would fail between secret changes. Opt-in only.
  RESTIC_MAX_SNAPSHOT_AGE_SECONDS: 0,
  RESTIC_MAX_OUTPUT_BYTES: 8388608,
  RESTIC_TIMEOUT_SECONDS: 120,
  RESTIC_RETRIES: 2,
};

export class Config implements ConfigOTelInterface {
  //
  public readonly CONFIG_FILE: string = "config.json";
  public readonly SERVICE_ID = "kubernetes-secrets-cloud-sync";
  public VERSION = "1";
  public LOG_LEVEL = DEFAULTS.LOG_LEVEL;
  public OPENTELEMETRY_COLLECTOR_HTTP_TRACES =
    DEFAULTS.OPENTELEMETRY_COLLECTOR_HTTP_TRACES;
  public OPENTELEMETRY_COLLECTOR_HTTP_METRICS =
    DEFAULTS.OPENTELEMETRY_COLLECTOR_HTTP_METRICS;
  public OPENTELEMETRY_COLLECTOR_HTTP_LOGS =
    DEFAULTS.OPENTELEMETRY_COLLECTOR_HTTP_LOGS;
  public OPENTELEMETRY_COLLECTOR_AWS = DEFAULTS.OPENTELEMETRY_COLLECTOR_AWS;
  public OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS =
    DEFAULTS.OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS;
  public OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS =
    DEFAULTS.OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS;
  public OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER =
    DEFAULTS.OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER;

  // Sync-specific configuration
  public SYNC_CRON_SCHEDULE = DEFAULTS.SYNC_CRON_SCHEDULE;
  public JOB_MODE = DEFAULTS.JOB_MODE;
  public ANNOTATION_PREFIX = DEFAULTS.ANNOTATION_PREFIX;
  public SECRET_NAME_PREFIX = DEFAULTS.SECRET_NAME_PREFIX;
  public DELETE_ORPHANED_SECRETS = DEFAULTS.DELETE_ORPHANED_SECRETS;
  public ORPHAN_CLEANUP_DRY_RUN = DEFAULTS.ORPHAN_CLEANUP_DRY_RUN;
  public ORPHAN_CLEANUP_MAX_DELETIONS: number | string =
    DEFAULTS.ORPHAN_CLEANUP_MAX_DELETIONS;
  public SYNC_FETCH_CONCURRENCY = DEFAULTS.SYNC_FETCH_CONCURRENCY;
  public SYNC_WRITE_CONCURRENCY = DEFAULTS.SYNC_WRITE_CONCURRENCY;
  public SYNC_FULL_VERIFY_EVERY_N_CYCLES =
    DEFAULTS.SYNC_FULL_VERIFY_EVERY_N_CYCLES;
  public SYNC_ALLOWED_PARTIAL_FAILURES =
    DEFAULTS.SYNC_ALLOWED_PARTIAL_FAILURES;
  public SYNC_CYCLE_TIMEOUT_SECONDS = DEFAULTS.SYNC_CYCLE_TIMEOUT_SECONDS;
  public SYNC_MAX_SECRETS_PER_ANNOTATION: number | string =
    DEFAULTS.SYNC_MAX_SECRETS_PER_ANNOTATION;
  public SHUTDOWN_GRACE_PERIOD_SECONDS = DEFAULTS.SHUTDOWN_GRACE_PERIOD_SECONDS;

  // Kubernetes client configuration
  public K8S_REQUEST_TIMEOUT_MS = DEFAULTS.K8S_REQUEST_TIMEOUT_MS;
  public K8S_RETRY_MAX_ATTEMPTS = DEFAULTS.K8S_RETRY_MAX_ATTEMPTS;

  // HTTP API configuration
  public API_PORT = DEFAULTS.API_PORT;
  public API_HOST = DEFAULTS.API_HOST;
  public API_AUTH_TOKEN = DEFAULTS.API_AUTH_TOKEN;
  public API_SYNC_MIN_INTERVAL_SECONDS: number | string =
    DEFAULTS.API_SYNC_MIN_INTERVAL_SECONDS;

  // Alibaba KMS configuration
  public ALIBABA_KMS_REGION = DEFAULTS.ALIBABA_KMS_REGION;
  public ALIBABA_KMS_ACCESS_KEY_ID = DEFAULTS.ALIBABA_KMS_ACCESS_KEY_ID;
  public ALIBABA_KMS_ACCESS_KEY_SECRET = DEFAULTS.ALIBABA_KMS_ACCESS_KEY_SECRET;
  public ALIBABA_KMS_SECURITY_TOKEN = DEFAULTS.ALIBABA_KMS_SECURITY_TOKEN;

  // AWS Secrets Manager configuration
  public AWS_SECRETSMANAGER_REGION = DEFAULTS.AWS_SECRETSMANAGER_REGION;
  public AWS_SECRETSMANAGER_ACCESS_KEY_ID =
    DEFAULTS.AWS_SECRETSMANAGER_ACCESS_KEY_ID;
  public AWS_SECRETSMANAGER_SECRET_ACCESS_KEY =
    DEFAULTS.AWS_SECRETSMANAGER_SECRET_ACCESS_KEY;
  public AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS =
    DEFAULTS.AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS;
  public AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS =
    DEFAULTS.AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS;

  // Restic configuration
  public RESTIC_REPOSITORY = DEFAULTS.RESTIC_REPOSITORY;
  public RESTIC_PASSWORD = DEFAULTS.RESTIC_PASSWORD;
  public RESTIC_PATH = DEFAULTS.RESTIC_PATH;
  public RESTIC_OPTIONS = DEFAULTS.RESTIC_OPTIONS;
  public RESTIC_HOST = DEFAULTS.RESTIC_HOST;
  public RESTIC_TAG = DEFAULTS.RESTIC_TAG;
  public RESTIC_SNAPSHOT_PATH = DEFAULTS.RESTIC_SNAPSHOT_PATH;
  public RESTIC_MAX_SNAPSHOT_AGE_SECONDS =
    DEFAULTS.RESTIC_MAX_SNAPSHOT_AGE_SECONDS;
  public RESTIC_MAX_OUTPUT_BYTES = DEFAULTS.RESTIC_MAX_OUTPUT_BYTES;
  public RESTIC_TIMEOUT_SECONDS = DEFAULTS.RESTIC_TIMEOUT_SECONDS;
  public RESTIC_RETRIES = DEFAULTS.RESTIC_RETRIES;

  constructor() {
    let version = "1";
    try {
      const pkg = fse.readJsonSync(path.resolve(__dirname, "../package.json"));
      if (pkg && pkg.version) {
        version = pkg.version;
      }
      // oxlint-disable-next-line no-unused-vars
    } catch (e) {
      // fallback to default "1"
    }
    this.VERSION = version;
  }

  /**
   * Immutable shallow copy of the effective config for one sync cycle. A
   * reload mutates the live instance in place, so a running cycle reads this
   * frozen snapshot instead and never sees a mixed old/new field set.
   */
  public snapshot(): Config {
    return Object.freeze(
      Object.assign(Object.create(Config.prototype), this),
    ) as Config;
  }

  public async reload(): Promise<void> {
    const content = await fse.readJson(this.CONFIG_FILE);
    // Validate the effective prefix before mutating any field so a rejected
    // reload leaves the previous configuration intact.
    const effectivePrefix =
      process.env.ANNOTATION_PREFIX !== undefined
        ? process.env.ANNOTATION_PREFIX
        : content.ANNOTATION_PREFIX !== undefined
          ? content.ANNOTATION_PREFIX
          : DEFAULTS.ANNOTATION_PREFIX;
    validateAnnotationPrefix(effectivePrefix);

    const resolve = (field: string): { value: any; source: string } => {
      if (process.env[field] !== undefined) {
        return { value: process.env[field], source: "environment" };
      }
      if (content[field] !== undefined) {
        return { value: content[field], source: "config" };
      }
      return { value: DEFAULTS[field as keyof typeof DEFAULTS], source: "defaults" };
    };
    const setIfSet = (field: string, displayLog = true) => {
      const { value, source } = resolve(field);
      const self = this as Record<string, any>;
      self[field] = value;
      if (displayLog) {
        logger.info(
          `Configuration Value: ${field}: ${self[field]} (from ${source})`,
        );
      } else {
        logger.info(
          `Configuration Value: ${field}: ******************** (from ${source})`,
        );
      }
    };
    const setBoundedIntIfSet = (field: string, min: number, max: number) => {
      const { value, source } = resolve(field);
      const fallback = DEFAULTS[field as keyof typeof DEFAULTS] as number;
      const self = this as Record<string, any>;
      self[field] = parseBoundedInt(value, fallback, min, max);
      logger.info(
        `Configuration Value: ${field}: ${self[field]} (from ${source})`,
      );
    };

    logger.info(`Configuration Value: CONFIG_FILE: ${this.CONFIG_FILE}`);
    logger.info(`Configuration Value: VERSION: ${this.VERSION}`);
    setIfSet("LOG_LEVEL");
    setIfSet("OPENTELEMETRY_COLLECTOR_HTTP_TRACES");
    setIfSet("OPENTELEMETRY_COLLECTOR_HTTP_METRICS");
    setIfSet("OPENTELEMETRY_COLLECTOR_HTTP_LOGS");
    setIfSet("OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS");
    setIfSet("OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS");
    setIfSet("OPENTELEMETRY_COLLECTOR_AWS");
    setIfSet("OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER", false);

    // Sync configuration
    setIfSet("SYNC_CRON_SCHEDULE");
    setIfSet("JOB_MODE");
    setIfSet("ANNOTATION_PREFIX");
    setIfSet("SECRET_NAME_PREFIX");
    setIfSet("DELETE_ORPHANED_SECRETS");
    setIfSet("ORPHAN_CLEANUP_DRY_RUN");
    setIfSet("ORPHAN_CLEANUP_MAX_DELETIONS");
    setBoundedIntIfSet("SYNC_FETCH_CONCURRENCY", 1, 32);
    setBoundedIntIfSet("SYNC_WRITE_CONCURRENCY", 1, 32);
    setBoundedIntIfSet("SYNC_FULL_VERIFY_EVERY_N_CYCLES", 0, 1000);
    setBoundedIntIfSet("SYNC_ALLOWED_PARTIAL_FAILURES", 0, 10000);
    setBoundedIntIfSet("SYNC_CYCLE_TIMEOUT_SECONDS", 1, 7200);
    setBoundedIntIfSet("SYNC_MAX_SECRETS_PER_ANNOTATION", 1, 1000);
    setBoundedIntIfSet("SHUTDOWN_GRACE_PERIOD_SECONDS", 1, 300);
    setBoundedIntIfSet("K8S_REQUEST_TIMEOUT_MS", 1000, 600000);
    setBoundedIntIfSet("K8S_RETRY_MAX_ATTEMPTS", 1, 10);

    // HTTP API configuration
    setBoundedIntIfSet("API_PORT", 1, 65535);
    setIfSet("API_HOST");
    if (typeof this.API_HOST !== "string" || this.API_HOST.trim() === "") {
      this.API_HOST = DEFAULTS.API_HOST;
    } else {
      this.API_HOST = this.API_HOST.trim();
    }
    // The bearer token is environment-only: a value in config.json is ignored
    // so it can never be baked into the image or a ConfigMap.
    this.API_AUTH_TOKEN = process.env.API_AUTH_TOKEN ?? DEFAULTS.API_AUTH_TOKEN;
    if (this.API_AUTH_TOKEN !== "") {
      logger.info(
        "Configuration Value: API_AUTH_TOKEN: ******************** (from environment)",
      );
    } else {
      logger.info("Configuration Value: API_AUTH_TOKEN: (not set)");
    }
    if (content["API_AUTH_TOKEN"] !== undefined) {
      logger.warn(
        "Configuration Value: API_AUTH_TOKEN must be set from the environment; the config.json value is ignored",
      );
    }
    setBoundedIntIfSet("API_SYNC_MIN_INTERVAL_SECONDS", 0, 3600);

    // Alibaba KMS configuration
    setIfSet("ALIBABA_KMS_REGION");
    setIfSet("ALIBABA_KMS_ACCESS_KEY_ID", false);
    setIfSet("ALIBABA_KMS_ACCESS_KEY_SECRET", false);
    setIfSet("ALIBABA_KMS_SECURITY_TOKEN", false);

    // AWS Secrets Manager configuration
    setIfSet("AWS_SECRETSMANAGER_REGION");
    setIfSet("AWS_SECRETSMANAGER_ACCESS_KEY_ID", false);
    setIfSet("AWS_SECRETSMANAGER_SECRET_ACCESS_KEY", false);
    setBoundedIntIfSet("AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS", 1000, 600000);
    setBoundedIntIfSet("AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS", 1000, 600000);

    // Restic configuration
    setIfSet("RESTIC_REPOSITORY", false);
    setIfSet("RESTIC_PASSWORD", false);
    setIfSet("RESTIC_PATH");
    setIfSet("RESTIC_OPTIONS", false);
    setIfSet("RESTIC_HOST");
    setIfSet("RESTIC_TAG");
    setIfSet("RESTIC_SNAPSHOT_PATH");
    setBoundedIntIfSet("RESTIC_MAX_SNAPSHOT_AGE_SECONDS", 0, 31536000);
    setBoundedIntIfSet("RESTIC_MAX_OUTPUT_BYTES", 65536, 268435456);
    setBoundedIntIfSet("RESTIC_TIMEOUT_SECONDS", 1, 3600);
    setBoundedIntIfSet("RESTIC_RETRIES", 0, 10);
  }
}
