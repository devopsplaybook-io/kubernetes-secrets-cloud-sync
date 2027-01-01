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

export class Config implements ConfigOTelInterface {
  //
  public readonly CONFIG_FILE: string = "config.json";
  public readonly SERVICE_ID = "kubernetes-secrets-cloud-sync";
  public VERSION = "1";
  public LOG_LEVEL = "info";
  public OPENTELEMETRY_COLLECTOR_HTTP_TRACES = "";
  public OPENTELEMETRY_COLLECTOR_HTTP_METRICS = "";
  public OPENTELEMETRY_COLLECTOR_HTTP_LOGS = "";
  public OPENTELEMETRY_COLLECTOR_AWS = false;
  public OPENTELEMETRY_COLLECTOR_EXPORT_LOGS_INTERVAL_SECONDS = 60;
  public OPENTELEMETRY_COLLECTOR_EXPORT_METRICS_INTERVAL_SECONDS = 60;
  public OPENTELEMETRY_COLLECT_AUTHORIZATION_HEADER = "";

  // Sync-specific configuration
  public SYNC_CRON_SCHEDULE = "*/5 * * * *";
  public JOB_MODE = false;
  public ANNOTATION_PREFIX = "secrets.cloudsync.devopsplaybook.io";
  public SECRET_NAME_PREFIX = "cloudsync-";
  public DELETE_ORPHANED_SECRETS = false;
  public ORPHAN_CLEANUP_DRY_RUN = false;
  public ORPHAN_CLEANUP_MAX_DELETIONS: number | string = 50;
  public SYNC_FETCH_CONCURRENCY = 4;
  public SYNC_WRITE_CONCURRENCY = 4;
  public SYNC_FULL_VERIFY_EVERY_N_CYCLES = 0;
  public SYNC_ALLOWED_PARTIAL_FAILURES = 0;
  public SYNC_CYCLE_TIMEOUT_SECONDS = 300;
  public SYNC_MAX_SECRETS_PER_ANNOTATION: number | string = 100;
  public SHUTDOWN_GRACE_PERIOD_SECONDS = 15;

  // Kubernetes client configuration
  public K8S_REQUEST_TIMEOUT_MS = 30000;
  public K8S_RETRY_MAX_ATTEMPTS = 3;

  // HTTP API configuration
  public API_PORT = 8080;
  public API_HOST = "127.0.0.1";
  public API_AUTH_TOKEN = "";
  public API_SYNC_MIN_INTERVAL_SECONDS: number | string = 10;

  // Alibaba KMS configuration
  public ALIBABA_KMS_REGION = "";
  public ALIBABA_KMS_ACCESS_KEY_ID = "";
  public ALIBABA_KMS_ACCESS_KEY_SECRET = "";
  public ALIBABA_KMS_SECURITY_TOKEN = "";

  // AWS Secrets Manager configuration
  public AWS_SECRETSMANAGER_REGION = "";
  public AWS_SECRETSMANAGER_ACCESS_KEY_ID = "";
  public AWS_SECRETSMANAGER_SECRET_ACCESS_KEY = "";
  public AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS = 10000;
  public AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS = 30000;

  // Restic configuration
  public RESTIC_REPOSITORY = "";
  public RESTIC_PASSWORD = "";
  public RESTIC_PATH = "";
  public RESTIC_OPTIONS = "";
  public RESTIC_HOST = "";
  public RESTIC_TAG = "";
  public RESTIC_SNAPSHOT_PATH = "";
  // Snapshots are produced when secrets are pushed, not on a schedule, so a
  // fixed freshness window would fail between secret changes. Opt-in only.
  public RESTIC_MAX_SNAPSHOT_AGE_SECONDS = 0;
  public RESTIC_MAX_OUTPUT_BYTES = 8388608;
  public RESTIC_TIMEOUT_SECONDS = 120;
  public RESTIC_RETRIES = 2;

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
    const setIfSet = (field: string, displayLog = true) => {
      let fromEnv = "defaults";
      const self = this as Record<string, any>;
      if (process.env[field] !== undefined) {
        self[field] = process.env[field];
        fromEnv = "environment";
      } else if (content[field] !== undefined) {
        self[field] = content[field];
        fromEnv = "config";
      }
      if (displayLog) {
        logger.info(
          `Configuration Value: ${field}: ${self[field]} (from ${fromEnv})`,
        );
      } else {
        logger.info(
          `Configuration Value: ${field}: ******************** (from ${fromEnv})`,
        );
      }
    };
    const setBoundedIntIfSet = (
      field: string,
      fallback: number,
      min: number,
      max: number,
    ) => {
      let fromEnv = "defaults";
      let raw: unknown;
      const self = this as Record<string, any>;
      if (process.env[field] !== undefined) {
        raw = process.env[field];
        fromEnv = "environment";
      } else if (content[field] !== undefined) {
        raw = content[field];
        fromEnv = "config";
      }
      self[field] = parseBoundedInt(raw, fallback, min, max);
      logger.info(
        `Configuration Value: ${field}: ${self[field]} (from ${fromEnv})`,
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
    setBoundedIntIfSet("SYNC_FETCH_CONCURRENCY", 4, 1, 32);
    setBoundedIntIfSet("SYNC_WRITE_CONCURRENCY", 4, 1, 32);
    setBoundedIntIfSet("SYNC_FULL_VERIFY_EVERY_N_CYCLES", 0, 0, 1000);
    setBoundedIntIfSet("SYNC_ALLOWED_PARTIAL_FAILURES", 0, 0, 10000);
    setBoundedIntIfSet("SYNC_CYCLE_TIMEOUT_SECONDS", 300, 1, 7200);
    setBoundedIntIfSet("SYNC_MAX_SECRETS_PER_ANNOTATION", 100, 1, 1000);
    setBoundedIntIfSet("SHUTDOWN_GRACE_PERIOD_SECONDS", 15, 1, 300);
    setBoundedIntIfSet("K8S_REQUEST_TIMEOUT_MS", 30000, 1000, 600000);
    setBoundedIntIfSet("K8S_RETRY_MAX_ATTEMPTS", 3, 1, 10);

    // HTTP API configuration
    setBoundedIntIfSet("API_PORT", 8080, 1, 65535);
    setIfSet("API_HOST");
    if (typeof this.API_HOST !== "string" || this.API_HOST.trim() === "") {
      this.API_HOST = "127.0.0.1";
    } else {
      this.API_HOST = this.API_HOST.trim();
    }
    // The bearer token is environment-only: a value in config.json is ignored
    // so it can never be baked into the image or a ConfigMap.
    this.API_AUTH_TOKEN = process.env.API_AUTH_TOKEN ?? "";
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
    setBoundedIntIfSet("API_SYNC_MIN_INTERVAL_SECONDS", 10, 0, 3600);

    // Alibaba KMS configuration
    setIfSet("ALIBABA_KMS_REGION");
    setIfSet("ALIBABA_KMS_ACCESS_KEY_ID", false);
    setIfSet("ALIBABA_KMS_ACCESS_KEY_SECRET", false);
    setIfSet("ALIBABA_KMS_SECURITY_TOKEN", false);

    // AWS Secrets Manager configuration
    setIfSet("AWS_SECRETSMANAGER_REGION");
    setIfSet("AWS_SECRETSMANAGER_ACCESS_KEY_ID", false);
    setIfSet("AWS_SECRETSMANAGER_SECRET_ACCESS_KEY", false);
    setBoundedIntIfSet(
      "AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS",
      10000,
      1000,
      600000,
    );
    setBoundedIntIfSet(
      "AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS",
      30000,
      1000,
      600000,
    );

    // Restic configuration
    setIfSet("RESTIC_REPOSITORY", false);
    setIfSet("RESTIC_PASSWORD", false);
    setIfSet("RESTIC_PATH");
    setIfSet("RESTIC_OPTIONS", false);
    setIfSet("RESTIC_HOST");
    setIfSet("RESTIC_TAG");
    setIfSet("RESTIC_SNAPSHOT_PATH");
    setBoundedIntIfSet("RESTIC_MAX_SNAPSHOT_AGE_SECONDS", 0, 0, 31536000);
    setBoundedIntIfSet("RESTIC_MAX_OUTPUT_BYTES", 8388608, 65536, 268435456);
    setBoundedIntIfSet("RESTIC_TIMEOUT_SECONDS", 120, 1, 3600);
    setBoundedIntIfSet("RESTIC_RETRIES", 2, 0, 10);
  }
}
