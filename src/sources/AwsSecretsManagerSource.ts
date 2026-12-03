import {
  GetSecretValueCommand,
  SecretsManagerClient,
  SecretsManagerClientConfig,
} from "@aws-sdk/client-secrets-manager";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { BaseSecretSource, SecretFetchOptions } from "./SecretSource";
import { Config } from "../Config";
import { OTelLogger } from "../OTelContext";
import { SecretFetchResult } from "../types";

const logger = OTelLogger().createModuleLogger("aws-secretsmanager-source");

/**
 * AWS Secrets Manager secret source implementation.
 *
 * Fetches secrets from AWS Secrets Manager using the GetSecretValue API.
 * A `SecretString` payload is parsed as a JSON object with key-value pairs;
 * if it is not valid JSON, it is stored under the `value` key. A binary
 * `SecretBinary` payload is stored, base64-encoded, under the `binary` key.
 *
 * Annotation key: secrets.cloudsync.devopsplaybook.io/aws-secretsmanager
 * Annotation value: comma-separated list of AWS Secrets Manager secret names
 * (or ARNs).
 *
 * Credentials are resolved in the following order:
 * 1. Explicit AWS_SECRETSMANAGER_ACCESS_KEY_ID / AWS_SECRETSMANAGER_SECRET_ACCESS_KEY
 * 2. AWS SDK default credential provider chain (env vars, IRSA, instance profile, ...)
 */
export class AwsSecretsManagerSource extends BaseSecretSource {
  readonly providerName = "aws-secretsmanager";
  private client: SecretsManagerClient | null = null;
  private readonly config: Config;

  constructor(config: Config) {
    super();
    this.config = config;
  }

  async init(): Promise<void> {
    if (!this.isAvailable()) {
      logger.warn(
        "AWS Secrets Manager source not configured. Required: AWS_SECRETSMANAGER_REGION",
      );
      return;
    }

    const clientConfig: SecretsManagerClientConfig = {
      region: this.config.AWS_SECRETSMANAGER_REGION,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: this.config.AWS_SECRETSMANAGER_CONNECT_TIMEOUT_MS,
        requestTimeout: this.config.AWS_SECRETSMANAGER_REQUEST_TIMEOUT_MS,
      }),
    };

    if (
      this.config.AWS_SECRETSMANAGER_ACCESS_KEY_ID &&
      this.config.AWS_SECRETSMANAGER_SECRET_ACCESS_KEY
    ) {
      clientConfig.credentials = {
        accessKeyId: this.config.AWS_SECRETSMANAGER_ACCESS_KEY_ID,
        secretAccessKey: this.config.AWS_SECRETSMANAGER_SECRET_ACCESS_KEY,
      };
      logger.info(
        `AWS Secrets Manager client initialized with static credentials (region: ${this.config.AWS_SECRETSMANAGER_REGION})`,
      );
    } else {
      logger.info(
        `AWS Secrets Manager client initialized with default credential chain (region: ${this.config.AWS_SECRETSMANAGER_REGION})`,
      );
    }

    this.client = new SecretsManagerClient(clientConfig);
  }

  async fetchSecret(
    secretName: string,
    options?: SecretFetchOptions,
  ): Promise<SecretFetchResult> {
    if (!this.client) {
      throw new Error("AWS Secrets Manager client not initialized");
    }
    options?.signal?.throwIfAborted();

    logger.info(`Fetching secret: ${secretName}`);
    const response = await this.client.send(
      new GetSecretValueCommand({ SecretId: secretName }),
      { abortSignal: options?.signal },
    );

    let raw: Record<string, unknown>;
    if (response.SecretString) {
      try {
        const parsed = JSON.parse(response.SecretString);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          raw = parsed as Record<string, unknown>;
        } else {
          raw = { value: response.SecretString };
        }
      } catch {
        raw = { value: response.SecretString };
      }
    } else if (response.SecretBinary) {
      // Binary secrets are surfaced as base64 under the `binary` data key.
      raw = { binary: Buffer.from(response.SecretBinary).toString("base64") };
    } else {
      throw new Error(`No secret data returned for secret: ${secretName}`);
    }

    logger.info(
      `Secret fetched: ${secretName} (${Object.keys(raw).length} keys)`,
    );

    return this.buildResult(secretName, raw);
  }

  isAvailable(config: Config = this.config): boolean {
    return !!config.AWS_SECRETSMANAGER_REGION;
  }
}
