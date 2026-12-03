import { AlibabaKmsSource } from "./AlibabaKmsSource";
import { Config } from "../Config";

const mockGetSecretValue = jest.fn();
const mockClientConstructor = jest.fn();
const mockOpenApiConfig = jest.fn();
const mockCredentialConstructor = jest.fn();

jest.mock("@alicloud/kms20160120", () => {
  class Kms20160120 {
    constructor(config: unknown) {
      mockClientConstructor(config);
    }
    getSecretValueWithOptions(...args: unknown[]) {
      return mockGetSecretValue(...args);
    }
  }
  class GetSecretValueRequest {
    secretName: string | undefined;
    constructor(props?: { secretName?: string }) {
      this.secretName = props?.secretName;
    }
  }
  return { __esModule: true, default: Kms20160120, GetSecretValueRequest };
});

jest.mock("@alicloud/openapi-client", () => ({
  Config: class {
    constructor(props?: unknown) {
      mockOpenApiConfig(props);
    }
  },
}));

jest.mock("@alicloud/credentials", () => ({
  __esModule: true,
  default: class {
    constructor(...args: unknown[]) {
      mockCredentialConstructor(...args);
    }
  },
}));

jest.mock("@alicloud/tea-util", () => ({
  RuntimeOptions: class {
    constructor(public props?: unknown) {
      void this.props;
    }
  },
}));

describe("AlibabaKmsSource", () => {
  let config: Config;
  let source: AlibabaKmsSource;
  let mockSleep: jest.SpyInstance;

  beforeEach(() => {
    config = new Config();
    config.ALIBABA_KMS_REGION = "cn-hangzhou";
    config.ALIBABA_KMS_ACCESS_KEY_ID = "key-id";
    config.ALIBABA_KMS_ACCESS_KEY_SECRET = "key-secret";
    source = new AlibabaKmsSource(config);
    mockGetSecretValue.mockReset();
    mockClientConstructor.mockClear();
    mockOpenApiConfig.mockClear();
    mockCredentialConstructor.mockClear();
    (source as unknown as { client: unknown }).client = {
      getSecretValueWithOptions: mockGetSecretValue,
    };
    mockSleep = jest
      .spyOn(source as unknown as { sleep: (ms: number) => Promise<void> }, "sleep")
      .mockResolvedValue(undefined);
  });

  afterEach(() => {
    mockSleep.mockRestore();
  });

  describe("init", () => {
    it("constructs the client with the region, endpoint and static keys", async () => {
      await source.init();

      expect(mockOpenApiConfig).toHaveBeenCalledWith({
        accessKeyId: "key-id",
        accessKeySecret: "key-secret",
        regionId: "cn-hangzhou",
        endpoint: "kms.cn-hangzhou.aliyuncs.com",
      });
      expect(mockCredentialConstructor).not.toHaveBeenCalled();
      expect(mockClientConstructor).toHaveBeenCalledWith(expect.anything());
    });

    it("includes the security token in the static credentials when set", async () => {
      config.ALIBABA_KMS_SECURITY_TOKEN = "sts-token";

      await source.init();

      expect(mockOpenApiConfig).toHaveBeenCalledWith({
        accessKeyId: "key-id",
        accessKeySecret: "key-secret",
        securityToken: "sts-token",
        regionId: "cn-hangzhou",
        endpoint: "kms.cn-hangzhou.aliyuncs.com",
      });
      expect(mockCredentialConstructor).not.toHaveBeenCalled();
    });

    it("uses the default credential chain when no static keys are set", async () => {
      config.ALIBABA_KMS_ACCESS_KEY_ID = "";
      config.ALIBABA_KMS_ACCESS_KEY_SECRET = "";

      await source.init();

      const props = mockOpenApiConfig.mock.calls[0][0] as Record<string, unknown>;
      expect(props.regionId).toBe("cn-hangzhou");
      expect(props.endpoint).toBe("kms.cn-hangzhou.aliyuncs.com");
      expect(props.accessKeyId).toBeUndefined();
      expect(props.accessKeySecret).toBeUndefined();
      expect(props.securityToken).toBeUndefined();
      expect(props.credential).toBeDefined();
      expect(mockCredentialConstructor).toHaveBeenCalledTimes(1);
      expect(mockClientConstructor).toHaveBeenCalledWith(expect.anything());
    });

    it("warns and uses the default credential chain on an incomplete static pair", async () => {
      config.ALIBABA_KMS_ACCESS_KEY_SECRET = "";
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      try {
        await source.init();

        const props = mockOpenApiConfig.mock.calls[0][0] as Record<string, unknown>;
        expect(props.accessKeyId).toBeUndefined();
        expect(props.accessKeySecret).toBeUndefined();
        expect(props.credential).toBeDefined();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "ALIBABA_KMS_ACCESS_KEY_ID and ALIBABA_KMS_ACCESS_KEY_SECRET must be set together",
          ),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("warns and ignores a security token without a static key pair", async () => {
      config.ALIBABA_KMS_ACCESS_KEY_ID = "";
      config.ALIBABA_KMS_ACCESS_KEY_SECRET = "";
      config.ALIBABA_KMS_SECURITY_TOKEN = "orphan-token";
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);

      try {
        await source.init();

        const props = mockOpenApiConfig.mock.calls[0][0] as Record<string, unknown>;
        expect(props.securityToken).toBeUndefined();
        expect(props.credential).toBeDefined();
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            "ALIBABA_KMS_SECURITY_TOKEN is set without ALIBABA_KMS_ACCESS_KEY_ID/SECRET",
          ),
        );
      } finally {
        warn.mockRestore();
      }
    });

    it("stores the constructed client", async () => {
      const fresh = new AlibabaKmsSource(config);
      mockGetSecretValue.mockResolvedValue({
        body: { secretDataType: "text", secretData: '{"A":"1"}' },
      });

      await fresh.init();
      const result = await fresh.fetchSecret("after-init");

      expect(result.data).toEqual({ A: "1" });
    });

    it("logs a warning and constructs no client when the region is missing", async () => {
      config.ALIBABA_KMS_REGION = "";

      await source.init();

      expect(mockClientConstructor).not.toHaveBeenCalled();
    });
  });

  it("rejects a fetch before init", async () => {
    const uninitialized = new AlibabaKmsSource(config);

    await expect(uninitialized.fetchSecret("any")).rejects.toThrow(
      "Alibaba KMS client not initialized",
    );
  });

  it("parses a JSON text secret", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "text", secretData: '{"A":"1","B":2}' },
    });

    const result = await source.fetchSecret("my-secret");

    expect(result).toEqual({
      provider: "alibaba-kms",
      secretName: "my-secret",
      data: { A: "1", B: "2" },
    });
  });

  it("rejects invalid JSON text secrets with a cause", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "text", secretData: "not-json" },
    });

    const error = await source.fetchSecret("bad-json").catch((err) => err);

    expect(error.message).toContain("is not valid JSON");
    expect(error.cause).toBeDefined();
  });

  it("rejects a JSON array payload", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "text", secretData: "[1,2,3]" },
    });

    await expect(source.fetchSecret("array")).rejects.toThrow(
      "must be a JSON object",
    );
  });

  it.each(["42", "null", "true", '"x"'])(
    "rejects the JSON scalar %p",
    async (secretData) => {
      mockGetSecretValue.mockResolvedValue({
        body: { secretDataType: "text", secretData },
      });

      await expect(source.fetchSecret("scalar")).rejects.toThrow(
        "must be a JSON object",
      );
    },
  );

  it("accepts an empty JSON object with zero data keys", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "text", secretData: "{}" },
    });

    const result = await source.fetchSecret("empty-object");

    expect(result.data).toEqual({});
  });

  it("matches the binary data type case-insensitively and keeps the payload", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "BINARY", secretData: "AAECAwQ=" },
    });

    const result = await source.fetchSecret("binary-upper");

    expect(result.data).toEqual({ binary: "AAECAwQ=" });
  });

  it("rejects a nested object payload", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "text", secretData: '{"a":{"b":1}}' },
    });

    await expect(source.fetchSecret("nested")).rejects.toThrow("non-scalar");
  });

  it("surfaces binary secrets as base64 under the binary key without parsing", async () => {
    mockGetSecretValue.mockResolvedValue({
      body: { secretDataType: "binary", secretData: "AAECAwQ=" },
    });

    const result = await source.fetchSecret("binary-secret");

    expect(result).toEqual({
      provider: "alibaba-kms",
      secretName: "binary-secret",
      data: { binary: "AAECAwQ=" },
    });
  });

  it("throws when no secret data is returned", async () => {
    mockGetSecretValue.mockResolvedValue({ body: {} });

    await expect(source.fetchSecret("empty")).rejects.toThrow(
      "No secret data returned for secret: empty",
    );
  });

  it("retries transient errors and succeeds", async () => {
    mockGetSecretValue
      .mockRejectedValueOnce(
        Object.assign(new Error("Throttling.User"), { code: "Throttling.User" }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("ServiceUnavailable"), {
          code: "ServiceUnavailable",
        }),
      )
      .mockResolvedValueOnce({
        body: { secretDataType: "text", secretData: '{"A":"1"}' },
      });

    const result = await source.fetchSecret("flaky");

    expect(result.data).toEqual({ A: "1" });
    expect(mockGetSecretValue).toHaveBeenCalledTimes(3);
    expect(mockSleep).toHaveBeenCalledTimes(2);
  });

  it("retries an HTTP-status transient error", async () => {
    mockGetSecretValue
      .mockRejectedValueOnce(
        Object.assign(new Error("service unavailable"), { statusCode: 503 }),
      )
      .mockResolvedValueOnce({
        body: { secretDataType: "text", secretData: '{"A":"1"}' },
      });

    const result = await source.fetchSecret("status-503");

    expect(result.data).toEqual({ A: "1" });
    expect(mockGetSecretValue).toHaveBeenCalledTimes(2);
    expect(mockSleep).toHaveBeenCalledTimes(1);
  });

  it("does not retry non-retryable errors", async () => {
    mockGetSecretValue.mockRejectedValue(
      Object.assign(new Error("Forbidden"), {
        code: "Forbidden",
        statusCode: 403,
      }),
    );

    await expect(source.fetchSecret("denied")).rejects.toThrow("Forbidden");
    expect(mockGetSecretValue).toHaveBeenCalledTimes(1);
  });

  it("throws the last error after exhausting retries", async () => {
    mockGetSecretValue.mockRejectedValue(
      Object.assign(new Error("InternalError"), { code: "InternalError" }),
    );

    await expect(source.fetchSecret("broken")).rejects.toThrow("InternalError");
    expect(mockGetSecretValue).toHaveBeenCalledTimes(3);
    expect(mockSleep).toHaveBeenCalledTimes(2);
  });

  it("sleep unrefs its timer and rejects when the signal aborts", async () => {
    // A fresh instance bypasses the instance-level sleep spy from beforeEach.
    const real = new AlibabaKmsSource(config);
    const unref = jest.fn();
    const setTimeoutSpy = jest
      .spyOn(global, "setTimeout")
      .mockImplementation((() => ({ unref })) as unknown as typeof setTimeout);
    try {
      const controller = new AbortController();
      const sleep = (
        real as unknown as {
          sleep(ms: number, signal?: AbortSignal): Promise<void>;
        }
      ).sleep(1_000, controller.signal);
      const expectation = expect(sleep).rejects.toThrow("aborted");
      controller.abort(new Error("aborted"));
      await expectation;
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });

  it("is available whenever a region is configured", () => {
    expect(source.isAvailable()).toBe(true);
    config.ALIBABA_KMS_ACCESS_KEY_ID = "";
    config.ALIBABA_KMS_ACCESS_KEY_SECRET = "";
    expect(source.isAvailable()).toBe(true);
    config.ALIBABA_KMS_REGION = "";
    expect(source.isAvailable()).toBe(false);
  });
});
