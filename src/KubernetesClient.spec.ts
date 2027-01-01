import { Config } from "./Config";
import {
  KubernetesClient,
  PARTIAL_METADATA_ACCEPT,
  hashSecretData,
} from "./KubernetesClient";
import { OTelSetTracer } from "./OTelContext";
import { instanceIdForPrefix, isValidLabelValue, normalizeSecretName } from "./SecretName";

// Mock @kubernetes/client-node
const mockListNamespace = jest.fn();
const mockReadNamespacedSecret = jest.fn();
const mockCreateNamespacedSecret = jest.fn();
const mockPatchNamespacedSecret = jest.fn();
const mockListSecretForAllNamespaces = jest.fn();
const mockDeleteNamespacedSecret = jest.fn();

jest.mock("@kubernetes/client-node", () => {
  class MockKubeConfig {
    loadFromDefault() {
      // no-op
    }
    makeApiClient() {
      return {
        listNamespace: (...args: unknown[]) => mockListNamespace(...args),
        readNamespacedSecret: (...args: unknown[]) =>
          mockReadNamespacedSecret(...args),
        createNamespacedSecret: (...args: unknown[]) =>
          mockCreateNamespacedSecret(...args),
        patchNamespacedSecret: (...args: unknown[]) =>
          mockPatchNamespacedSecret(...args),
        listSecretForAllNamespaces: (...args: unknown[]) =>
          mockListSecretForAllNamespaces(...args),
        deleteNamespacedSecret: (...args: unknown[]) =>
          mockDeleteNamespacedSecret(...args),
      };
    }
  }
  class MockApiException extends Error {
    code: number;
    body: unknown;
    headers: Record<string, string>;
    constructor(
      code: number,
      message: string,
      body: unknown,
      headers: Record<string, string>,
    ) {
      super(message);
      this.code = code;
      this.body = body;
      this.headers = headers;
    }
  }
  class MockObservable<T> {
    constructor(private readonly promise: Promise<T>) {}
    toPromise() {
      return this.promise;
    }
    pipe<S>(callback: (value: T) => S | Promise<S>) {
      return new MockObservable(this.promise.then(callback));
    }
  }
  return {
    KubeConfig: MockKubeConfig,
    CoreV1Api: {},
    ApiException: MockApiException,
    Observable: MockObservable,
  };
});

const { ApiException } = jest.requireMock("@kubernetes/client-node") as {
  ApiException: new (
    code: number,
    message: string,
    body: unknown,
    headers: Record<string, string>,
  ) => Error;
};

const NOT_FOUND = Object.assign(new Error("Not Found"), { code: 404 });
const CONFLICT = Object.assign(new Error("Conflict"), { code: 409 });
const INVALID_PATCH = Object.assign(new Error("Invalid"), { code: 422 });
const MANAGED_LABELS = {
  "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
};

function managedSecret(
  extra: {
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    resourceVersion?: string;
  } = {},
) {
  return {
    metadata: {
      name: "cloudsync-my-secret",
      namespace: "default",
      labels: { ...MANAGED_LABELS, ...extra.labels },
      annotations: extra.annotations ?? {},
      ...(extra.resourceVersion !== undefined
        ? { resourceVersion: extra.resourceVersion }
        : {}),
    },
    type: "Opaque",
    data: {},
  };
}

function encodeData(
  data: Record<string, string>,
): Record<string, string> {
  const encoded: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    encoded[key] = Buffer.from(value).toString("base64");
  }
  return encoded;
}

/** A Secret as this controller would leave it after a successful cycle. */
function convergedSecret(
  client: KubernetesClient,
  sourceName: string,
  data: Record<string, string>,
): Record<string, any> {
  const labels: Record<string, string> = {
    "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
    "cloudsync.devopsplaybook.io/instance": client.instanceId,
  };
  if (isValidLabelValue(sourceName)) {
    labels["cloudsync.devopsplaybook.io/secret-name"] = sourceName;
  }
  return {
    metadata: {
      name: normalizeSecretName(sourceName, "cloudsync-"),
      namespace: "default",
      labels,
      annotations: {
        "cloudsync.devopsplaybook.io/source-name": sourceName,
        "cloudsync.devopsplaybook.io/data-hash": hashSecretData(data),
      },
    },
    type: "Opaque",
    data: encodeData(data),
  };
}

/**
 * Regression guard: every CoreV1Api method the controller calls must be
 * declared by the installed @kubernetes/client-node typings. The 2026-10-24
 * incident shipped a call to a method that v2 renamed (getNamespacedSecret ->
 * readNamespacedSecret); the unit mock defined it, so tests passed while every
 * upsert failed in production. The typings are text-checked because the
 * package is ESM-only and cannot be require()d inside Jest.
 */
describe("KubernetesClient client-method contract", () => {
  it("only calls CoreV1Api methods declared by @kubernetes/client-node", () => {
    const { readFileSync } = require("fs");
    const { dirname, join } = require("path");
    const packageDir = dirname(
      require.resolve("@kubernetes/client-node/package.json"),
    );
    // The package entry typings re-export the generated API surface; the
    // CoreV1Api declarations live in the generated API module.
    const declared = readFileSync(
      join(packageDir, "dist", "gen", "apis", "CoreV1Api.d.ts"),
      "utf8",
    );
    const source = readFileSync(join(__dirname, "KubernetesClient.ts"), "utf8");
    const calledMethods = [
      ...new Set(
        [...source.matchAll(/this\.k8sApi\.([A-Za-z0-9]+)\(/g)].map(
          (match) => match[1],
        ),
      ),
    ];
    expect(calledMethods.length).toBeGreaterThan(0);
    for (const method of calledMethods) {
      const isDeclared = declared.includes(`${method}(`);
      expect(isDeclared).toBe(true);
    }
  });
});

describe("KubernetesClient", () => {
  let config: Config;
  let client: KubernetesClient;

  beforeEach(() => {
    jest.clearAllMocks();
    config = new Config();
    client = new KubernetesClient(config);
  });

  describe("getNamespaceSyncRequests", () => {
    it("should return empty array when no namespaces have annotations", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          { metadata: { name: "default", annotations: {} } },
          { metadata: { name: "kube-system", annotations: {} } },
        ],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toEqual([]);
    });

    it("should return sync requests for namespaces with matching annotations", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "default",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms":
                  "secret-a,secret-b",
              },
            },
          },
          {
            metadata: {
              name: "production",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/aws-secretsmanager":
                  "prod-db-pass",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        namespace: "default",
        annotations: [
          { provider: "alibaba-kms", secretNames: ["secret-a", "secret-b"] },
        ],
      });
      expect(result[1]).toEqual({
        namespace: "production",
        annotations: [
          { provider: "aws-secretsmanager", secretNames: ["prod-db-pass"] },
        ],
      });
    });

    it("should skip annotations that do not match the prefix", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "test",
              annotations: {
                "some-other-prefix/foo": "bar",
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "my-secret",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toHaveLength(1);
      expect(result[0].annotations).toHaveLength(1);
      expect(result[0].annotations[0].provider).toBe("alibaba-kms");
    });

    it("should skip namespaces without any annotations", async () => {
      mockListNamespace.mockResolvedValue({
        items: [{ metadata: { name: "default" } }],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toEqual([]);
    });

    it("should skip namespaces without a name", async () => {
      mockListNamespace.mockResolvedValue({
        items: [{ metadata: { annotations: {} } }],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toEqual([]);
    });

    it("should handle empty secret names in annotation values", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "test",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toHaveLength(0);
    });

    it("should parse multiple providers on the same namespace", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "multi-provider",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "secret1",
                "secrets.cloudsync.devopsplaybook.io/aws-secretsmanager":
                  "secret2",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();
      expect(result).toHaveLength(1);
      expect(result[0].annotations).toHaveLength(2);
      expect(result[0].annotations[0].provider).toBe("alibaba-kms");
      expect(result[0].annotations[1].provider).toBe("aws-secretsmanager");
    });

    it("paginates the cluster-wide namespace list with limit and _continue", async () => {
      mockListNamespace
        .mockResolvedValueOnce({
          items: [
            {
              metadata: {
                name: "ns-a",
                annotations: {
                  "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "a",
                },
              },
            },
          ],
          metadata: { _continue: "tok" },
        })
        .mockResolvedValueOnce({
          items: [
            {
              metadata: {
                name: "ns-b",
                annotations: {
                  "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "b",
                },
              },
            },
          ],
          metadata: {},
        });

      const result = await client.getNamespaceSyncRequests();

      expect(result.map((request) => request.namespace)).toEqual([
        "ns-a",
        "ns-b",
      ]);
      expect(mockListNamespace).toHaveBeenCalledTimes(2);
      expect(mockListNamespace.mock.calls[0][0]).toEqual({
        limit: 500,
        _continue: undefined,
      });
      expect(mockListNamespace.mock.calls[1][0]).toEqual({
        limit: 500,
        _continue: "tok",
      });
    });

    it("parses the reserved allowed-sources annotation without treating it as a provider", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "restricted",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "secret-a",
                "secrets.cloudsync.devopsplaybook.io/allowed-sources":
                  "alibaba-kms,restic",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();

      expect(result).toHaveLength(1);
      expect(result[0].annotations).toEqual([
        { provider: "alibaba-kms", secretNames: ["secret-a"] },
      ]);
      expect(result[0].allowedSources).toEqual(["alibaba-kms", "restic"]);
    });

    it("trims, dedupes and normalizes full-key allow-list entries", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "restricted",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/restic": "secret-a",
                "secrets.cloudsync.devopsplaybook.io/allowed-sources":
                  " restic , secrets.cloudsync.devopsplaybook.io/restic,alibaba-kms,",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();

      expect(result[0].allowedSources).toEqual(["restic", "alibaba-kms"]);
    });

    it("returns an empty allow-list for an empty allowed-sources value", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "deny-all",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "secret-a",
                "secrets.cloudsync.devopsplaybook.io/allowed-sources": "",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();

      expect(result[0].allowedSources).toEqual([]);
    });

    it("omits allowedSources when the annotation is absent", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "unrestricted",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "secret-a",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();

      expect(result[0]).not.toHaveProperty("allowedSources");
    });

    it("skips a namespace that only carries the allowed-sources annotation", async () => {
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "no-providers",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/allowed-sources":
                  "alibaba-kms",
              },
            },
          },
        ],
      });

      const result = await client.getNamespaceSyncRequests();

      expect(result).toEqual([]);
    });

    it("moves the reserved allow-list key with a custom ANNOTATION_PREFIX", async () => {
      const customConfig = new Config();
      customConfig.ANNOTATION_PREFIX = "example.com/secrets";
      const prefixedClient = new KubernetesClient(customConfig);

      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "prefixed",
              annotations: {
                "example.com/secrets/alibaba-kms": "secret-a",
                "example.com/secrets/allowed-sources": "alibaba-kms",
                "secrets.cloudsync.devopsplaybook.io/allowed-sources": "restic",
              },
            },
          },
        ],
      });

      const result = await prefixedClient.getNamespaceSyncRequests();

      expect(result).toHaveLength(1);
      expect(result[0].annotations).toEqual([
        { provider: "alibaba-kms", secretNames: ["secret-a"] },
      ]);
      expect(result[0].allowedSources).toEqual(["alibaba-kms"]);
    });
  });

  describe("upsertSecret", () => {
    it("creates a normalized secret with source-name annotation and labels", async () => {
      mockReadNamespacedSecret.mockRejectedValue(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "prod/my-app/database", {
        username: "admin",
        password: "s3cret",
      });

      expect(mockReadNamespacedSecret.mock.calls[0][0]).toEqual({
        name: "cloudsync-prod-my-app-database",
        namespace: "default",
      });
      expect(mockCreateNamespacedSecret.mock.calls[0][0]).toEqual({
        namespace: "default",
        body: expect.objectContaining({
          apiVersion: "v1",
          kind: "Secret",
          metadata: expect.objectContaining({
            name: "cloudsync-prod-my-app-database",
            labels: {
              "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
              "cloudsync.devopsplaybook.io/instance": client.instanceId,
            },
            annotations: {
              "cloudsync.devopsplaybook.io/source-name":
                "prod/my-app/database",
              "cloudsync.devopsplaybook.io/data-hash": hashSecretData({
                username: "admin",
                password: "s3cret",
              }),
            },
          }),
          type: "Opaque",
          data: {
            username: Buffer.from("admin").toString("base64"),
            password: Buffer.from("s3cret").toString("base64"),
          },
        }),
      });
    });

    it("sets the secret-name label when the source name is a valid label value", async () => {
      mockReadNamespacedSecret.mockRejectedValue(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockCreateNamespacedSecret.mock.calls[0][0]).toEqual({
        namespace: "default",
        body: expect.objectContaining({
          metadata: expect.objectContaining({
            name: "cloudsync-my-secret",
            labels: expect.objectContaining({
              "cloudsync.devopsplaybook.io/secret-name": "my-secret",
            }),
          }),
        }),
      });
    });

    it("updates a managed secret with a JSON Patch preserving foreign metadata", async () => {
      mockReadNamespacedSecret.mockResolvedValue({
        metadata: {
          name: "cloudsync-my-secret",
          namespace: "default",
          labels: { ...MANAGED_LABELS, "foreign-label": "keep-me" },
          annotations: { "foreign-annotation": "keep-me-too" },
        },
        type: "Opaque",
        data: {},
      });
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "new-value" });

      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value: any;
      }>;
      const paths = body.map((op) => op.path);
      // Only our own keys are touched; foreign metadata is never in the patch.
      expect(paths).toEqual(
        expect.arrayContaining([
          "/metadata/labels/cloudsync.devopsplaybook.io~1instance",
          "/metadata/labels/cloudsync.devopsplaybook.io~1secret-name",
          "/metadata/annotations/cloudsync.devopsplaybook.io~1source-name",
          "/metadata/annotations/cloudsync.devopsplaybook.io~1data-hash",
          "/data",
        ]),
      );
      expect(JSON.stringify(body)).not.toContain("foreign-label");
      expect(JSON.stringify(body)).not.toContain("foreign-annotation");
      expect(
        body.find(
          (op) =>
            op.path ===
            "/metadata/labels/cloudsync.devopsplaybook.io~1secret-name",
        )?.value,
      ).toBe("my-secret");
      expect(body.find((op) => op.path === "/data")?.value).toEqual({
        key: Buffer.from("new-value").toString("base64"),
      });
    });

    it("removes a stale secret-name label when the source name is not a valid label value", async () => {
      mockReadNamespacedSecret.mockResolvedValue({
        metadata: {
          name: "cloudsync-prod-my-app-database",
          namespace: "default",
          labels: {
            ...MANAGED_LABELS,
            "cloudsync.devopsplaybook.io/secret-name": "stale",
            "foreign-label": "keep-me",
          },
          annotations: {},
        },
      });
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "prod/my-app/database", {
        key: "value",
      });

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(body).toContainEqual({
        op: "remove",
        path: "/metadata/labels/cloudsync.devopsplaybook.io~1secret-name",
      });
      expect(JSON.stringify(body)).not.toContain("foreign-label");
    });

    it("does not patch an unchanged secret and reports it", async () => {
      mockReadNamespacedSecret.mockResolvedValue(
        convergedSecret(client, "my-secret", { key: "value", other: "two" }),
      );

      await expect(
        client.upsertSecret("default", "my-secret", {
          other: "two",
          key: "value",
        }),
      ).resolves.toBe("unchanged");

      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
    });

    it("treats existing Buffer data as unchanged", async () => {
      const converged = convergedSecret(client, "my-secret", {
        key: "value",
      });
      converged.data.key = Buffer.from("value");
      mockReadNamespacedSecret.mockResolvedValue(converged);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("unchanged");
      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
    });

    it("converges a stale secret-name label with a metadata-only patch", async () => {
      const converged = convergedSecret(client, "prod/my-app/database", {
        key: "value",
      });
      converged.metadata.labels["cloudsync.devopsplaybook.io/secret-name"] =
        "stale";
      mockReadNamespacedSecret.mockResolvedValue(converged);
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret("default", "prod/my-app/database", {
          key: "value",
        }),
      ).resolves.toBe("updated");

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(body).toEqual([
        {
          op: "remove",
          path: "/metadata/labels/cloudsync.devopsplaybook.io~1secret-name",
        },
      ]);
    });

    it("adds the data-hash annotation to a legacy secret without touching data", async () => {
      const legacy = convergedSecret(client, "my-secret", { key: "value" });
      delete legacy.metadata.annotations[
        "cloudsync.devopsplaybook.io/data-hash"
      ];
      mockReadNamespacedSecret.mockResolvedValue(legacy);
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("updated");

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: Record<string, string>;
      }>;
      expect(body).toHaveLength(1);
      expect(body[0].path).toBe(
        "/metadata/annotations/cloudsync.devopsplaybook.io~1data-hash",
      );
      expect(body[0].value).toBe(hashSecretData({ key: "value" }));
    });

    it("patches data and the hash when the payload changes", async () => {
      mockReadNamespacedSecret.mockResolvedValue(
        convergedSecret(client, "my-secret", { key: "old" }),
      );
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret("default", "my-secret", { key: "new" }),
      ).resolves.toBe("updated");

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: any;
      }>;
      const paths = body.map((op) => op.path);
      expect(paths).toContain("/data");
      expect(paths).toContain(
        "/metadata/annotations/cloudsync.devopsplaybook.io~1data-hash",
      );
      const dataOp = body.find((op) => op.path === "/data");
      expect(dataOp?.value).toEqual(encodeData({ key: "new" }));
      const hashOp = body.find(
        (op) =>
          op.path ===
          "/metadata/annotations/cloudsync.devopsplaybook.io~1data-hash",
      );
      expect(hashOp?.value).toBe(hashSecretData({ key: "new" }));
    });

    it("patches data when the hash matches but the data was tampered with", async () => {
      const tampered = convergedSecret(client, "my-secret", { key: "value" });
      tampered.data.key = Buffer.from("tampered").toString("base64");
      mockReadNamespacedSecret.mockResolvedValue(tampered);
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("updated");

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body;
      expect(body).toHaveLength(1);
      expect(body[0].path).toBe("/data");
      expect(body[0].value).toEqual(encodeData({ key: "value" }));
    });

    it("returns created or updated according to the write performed", async () => {
      mockReadNamespacedSecret.mockRejectedValueOnce(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});
      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("created");

      mockReadNamespacedSecret.mockResolvedValue(
        convergedSecret(client, "my-secret", { key: "value" }),
      );
      mockPatchNamespacedSecret.mockResolvedValue({});
      await expect(
        client.upsertSecret("default", "my-secret", { key: "changed" }),
      ).resolves.toBe("updated");
    });

    it("hashes data independently of key insertion order", () => {
      expect(hashSecretData({ a: "1", b: "2" })).toBe(
        hashSecretData({ b: "2", a: "1" }),
      );
    });

    it("refuses to overwrite an unmanaged secret", async () => {
      mockReadNamespacedSecret.mockResolvedValue({
        metadata: {
          name: "cloudsync-my-secret",
          namespace: "default",
          labels: { "app.kubernetes.io/managed-by": "helm" },
          annotations: {},
        },
      });

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow(
        'Refusing to overwrite unmanaged Secret "default/cloudsync-my-secret" for cloud secret "my-secret"',
      );

      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
    });

    it("adopts a secret carrying the adoption annotation", async () => {
      mockReadNamespacedSecret.mockResolvedValue({
        metadata: {
          name: "cloudsync-my-secret",
          namespace: "default",
          labels: { "app.kubernetes.io/managed-by": "helm" },
          annotations: { "cloudsync.devopsplaybook.io/adopt": "true" },
        },
      });
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(1);
      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(
        body.find(
          (op) =>
            op.path ===
            "/metadata/labels/app.kubernetes.io~1managed-by",
        )?.value,
      ).toBe("kubernetes-secrets-cloud-sync");
      expect(body).toContainEqual({
        op: "remove",
        path: "/metadata/annotations/cloudsync.devopsplaybook.io~1adopt",
      });
    });

    it("refuses a Secret managed by a different instance without adoption", async () => {
      mockReadNamespacedSecret.mockResolvedValue(
        managedSecret({
          labels: {
            "cloudsync.devopsplaybook.io/instance": "another-instance",
          },
        }),
      );

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow(
        'managed by another instance of kubernetes-secrets-cloud-sync (instance "another-instance"',
      );
      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
    });

    it("adopts a Secret managed by a different instance carrying the adoption annotation", async () => {
      mockReadNamespacedSecret.mockResolvedValue(
        managedSecret({
          labels: {
            "cloudsync.devopsplaybook.io/instance": "another-instance",
          },
          annotations: { "cloudsync.devopsplaybook.io/adopt": "true" },
        }),
      );
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("updated");

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(
        body.find(
          (op) =>
            op.path ===
            "/metadata/labels/cloudsync.devopsplaybook.io~1instance",
        )?.value,
      ).toBe(client.instanceId);
    });

    it("backfills the instance label on legacy Secrets", async () => {
      mockReadNamespacedSecret.mockResolvedValue(managedSecret());
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(
        body.find(
          (op) =>
            op.path ===
            "/metadata/labels/cloudsync.devopsplaybook.io~1instance",
        )?.value,
      ).toBe(client.instanceId);
    });

    it("guards the patch with a resourceVersion test", async () => {
      const converged = convergedSecret(client, "my-secret", { key: "old" });
      converged.metadata.resourceVersion = "42";
      mockReadNamespacedSecret.mockResolvedValue(converged);
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "new" });

      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(body[0]).toEqual({
        op: "test",
        path: "/metadata/resourceVersion",
        value: "42",
      });
    });

    it("re-reads and patches when a concurrent create returns 409", async () => {
      mockReadNamespacedSecret
        .mockRejectedValueOnce(NOT_FOUND)
        .mockResolvedValueOnce(managedSecret());
      mockCreateNamespacedSecret.mockRejectedValueOnce(CONFLICT);
      mockPatchNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockCreateNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("retries a 422 patch failure once when the resourceVersion changed", async () => {
      const initial = managedSecret({ resourceVersion: "1" });
      const fresh = managedSecret({ resourceVersion: "2" });
      mockReadNamespacedSecret
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(fresh);
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(INVALID_PATCH)
        .mockResolvedValueOnce({});

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).resolves.toBe("updated");

      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
      const retryBody = mockPatchNamespacedSecret.mock.calls[1][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(retryBody[0]).toEqual({
        op: "test",
        path: "/metadata/resourceVersion",
        value: "2",
      });
      expect(retryBody.find((op) => op.path === "/data")?.value).toEqual(
        encodeData({ key: "value" }),
      );
    });

    it("throws when the 422 retry fails again", async () => {
      const initial = managedSecret({ resourceVersion: "1" });
      const fresh = managedSecret({ resourceVersion: "2" });
      mockReadNamespacedSecret
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(fresh);
      mockPatchNamespacedSecret.mockRejectedValue(INVALID_PATCH);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Invalid");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("rethrows a 422 without retrying when the resourceVersion is unchanged", async () => {
      const initial = managedSecret({ resourceVersion: "1" });
      const unchanged = managedSecret({ resourceVersion: "1" });
      mockReadNamespacedSecret
        .mockResolvedValueOnce(initial)
        .mockResolvedValueOnce(unchanged);
      mockPatchNamespacedSecret.mockRejectedValue(INVALID_PATCH);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Invalid");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
    });

    it("rethrows a 422 without recreating when the Secret was deleted", async () => {
      const initial = managedSecret({ resourceVersion: "1" });
      mockReadNamespacedSecret
        .mockResolvedValueOnce(initial)
        .mockRejectedValueOnce(NOT_FOUND);
      mockPatchNamespacedSecret.mockRejectedValue(INVALID_PATCH);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Invalid");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
    });

    it("rethrows a 422 without a GET when the patch had no resourceVersion test", async () => {
      mockReadNamespacedSecret.mockResolvedValue(managedSecret());
      mockPatchNamespacedSecret.mockRejectedValueOnce(INVALID_PATCH);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Invalid");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("retries a 409 patch conflict once with fresh metadata", async () => {
      mockReadNamespacedSecret
        .mockResolvedValueOnce(managedSecret())
        .mockResolvedValueOnce(managedSecret());
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(CONFLICT)
        .mockResolvedValueOnce({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("throws when the 409 patch keeps conflicting", async () => {
      mockReadNamespacedSecret
        .mockResolvedValueOnce(managedSecret())
        .mockResolvedValueOnce(managedSecret());
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(CONFLICT)
        .mockRejectedValueOnce(CONFLICT);

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Conflict");
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("recreates the secret when the patch returns 404", async () => {
      mockReadNamespacedSecret.mockResolvedValue(managedSecret());
      mockPatchNamespacedSecret.mockRejectedValue(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockCreateNamespacedSecret.mock.calls[0][0]).toEqual({
        namespace: "default",
        body: expect.objectContaining({
          metadata: expect.objectContaining({ name: "cloudsync-my-secret" }),
        }),
      });
    });

    it("updates the secret when the recreate after a patch 404 loses the create race (409)", async () => {
      mockReadNamespacedSecret.mockResolvedValue(managedSecret());
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(NOT_FOUND)
        .mockResolvedValueOnce({});
      mockCreateNamespacedSecret.mockRejectedValueOnce(CONFLICT);

      const result = await client.upsertSecret("default", "my-secret", {
        key: "value",
      });

      expect(result).toBe("updated");
      expect(mockCreateNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("updates the secret when a 409 re-read returns null and the recreate races (409)", async () => {
      mockReadNamespacedSecret
        .mockResolvedValueOnce(managedSecret())
        .mockRejectedValueOnce(NOT_FOUND)
        .mockResolvedValueOnce(managedSecret());
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(CONFLICT)
        .mockResolvedValueOnce({});
      mockCreateNamespacedSecret.mockRejectedValueOnce(CONFLICT);

      const result = await client.upsertSecret("default", "my-secret", {
        key: "value",
      });

      expect(result).toBe("updated");
      expect(mockCreateNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(3);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("propagates non-404 errors from the initial GET", async () => {
      mockReadNamespacedSecret.mockRejectedValue(
        Object.assign(new Error("Forbidden"), { code: 403 }),
      );

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Forbidden");
      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
    });

    it("treats a Kubernetes ApiException 404 as not found", async () => {
      mockReadNamespacedSecret.mockRejectedValue(
        new ApiException(404, "Not Found", {}, {}),
      );
      mockCreateNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      expect(mockCreateNamespacedSecret.mock.calls[0][0]).toEqual({
        namespace: "default",
        body: expect.objectContaining({
          metadata: expect.objectContaining({ name: "cloudsync-my-secret" }),
        }),
      });
    });

    const managedKnown = (
      dataHash: string | undefined,
      labels?: Record<string, string>,
    ) => ({
      namespace: "default",
      name: "cloudsync-my-secret",
      sourceName: "my-secret",
      labels: labels ?? {
        "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
        "cloudsync.devopsplaybook.io/instance": client.instanceId,
        "cloudsync.devopsplaybook.io/secret-name": "my-secret",
      },
      dataHash,
      resourceVersion: "42",
    });

    it("skips the GET and reports unchanged when the listed hash matches", async () => {
      const data = { key: "value" };

      await expect(
        client.upsertSecret(
          "default",
          "my-secret",
          data,
          undefined,
          undefined,
          managedKnown(hashSecretData(data)),
        ),
      ).resolves.toBe("unchanged");

      expect(mockReadNamespacedSecret).not.toHaveBeenCalled();
      expect(mockPatchNamespacedSecret).not.toHaveBeenCalled();
      expect(mockCreateNamespacedSecret).not.toHaveBeenCalled();
    });

    it("patches data from the listed metadata without a GET when the hash changed", async () => {
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret(
          "default",
          "my-secret",
          { key: "new" },
          undefined,
          undefined,
          managedKnown(hashSecretData({ key: "old" })),
        ),
      ).resolves.toBe("updated");

      expect(mockReadNamespacedSecret).not.toHaveBeenCalled();
      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: any;
      }>;
      expect(body).toContainEqual({
        op: "test",
        path: "/metadata/resourceVersion",
        value: "42",
      });
      expect(body.find((op) => op.path === "/data")?.value).toEqual(
        encodeData({ key: "new" }),
      );
      expect(
        body.find(
          (op) =>
            op.path ===
            "/metadata/annotations/cloudsync.devopsplaybook.io~1data-hash",
        )?.value,
      ).toBe(hashSecretData({ key: "new" }));
    });

    it("clears data from the listed metadata when the desired payload is empty", async () => {
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret(
          "default",
          "my-secret",
          {},
          undefined,
          undefined,
          managedKnown(hashSecretData({ key: "old" })),
        ),
      ).resolves.toBe("updated");

      expect(mockReadNamespacedSecret).not.toHaveBeenCalled();
      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: any;
      }>;
      expect(body.find((op) => op.path === "/data")?.value).toEqual({});
    });

    it("produces a metadata-only patch from the list when only a label is stale", async () => {
      const data = { key: "value" };
      mockPatchNamespacedSecret.mockResolvedValue({});

      await expect(
        client.upsertSecret(
          "default",
          "my-secret",
          data,
          undefined,
          undefined,
          managedKnown(hashSecretData(data), {
            "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
            "cloudsync.devopsplaybook.io/instance": client.instanceId,
            "cloudsync.devopsplaybook.io/secret-name": "stale",
          }),
        ),
      ).resolves.toBe("updated");

      expect(mockReadNamespacedSecret).not.toHaveBeenCalled();
      const body = mockPatchNamespacedSecret.mock.calls[0][0].body as Array<{
        op: string;
        path: string;
        value?: unknown;
      }>;
      expect(body.some((op) => op.path === "/data")).toBe(false);
      expect(body).toContainEqual({
        op: "add",
        path: "/metadata/labels/cloudsync.devopsplaybook.io~1secret-name",
        value: "my-secret",
      });
    });

    it("keeps the GET-first flow for names it cannot prove it manages", async () => {
      const base = managedKnown("hash");
      const cases = [
        { ...base, name: "cloudsync-other" },
        { ...base, labels: {} },
        { ...base, dataHash: undefined },
      ];

      for (const known of cases) {
        jest.clearAllMocks();
        mockReadNamespacedSecret.mockRejectedValue(NOT_FOUND);
        mockCreateNamespacedSecret.mockResolvedValue({});
        await expect(
          client.upsertSecret(
            "default",
            "my-secret",
            { key: "value" },
            undefined,
            undefined,
            known,
          ),
        ).resolves.toBe("created");
        expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
      }
    });

    it("re-reads and retries with a data compare when the listed patch fails with 422", async () => {
      mockPatchNamespacedSecret
        .mockRejectedValueOnce(INVALID_PATCH)
        .mockResolvedValueOnce({});
      const fresh = convergedSecret(client, "my-secret", { key: "old" });
      fresh.metadata.resourceVersion = "43";
      mockReadNamespacedSecret.mockResolvedValue(fresh);

      await expect(
        client.upsertSecret(
          "default",
          "my-secret",
          { key: "new" },
          undefined,
          undefined,
          managedKnown(hashSecretData({ key: "old" })),
        ),
      ).resolves.toBe("updated");

      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
      expect(mockPatchNamespacedSecret).toHaveBeenCalledTimes(2);
      const retryBody = mockPatchNamespacedSecret.mock.calls[1][0].body as Array<{
        op: string;
        path: string;
        value?: any;
      }>;
      expect(retryBody[0]).toEqual({
        op: "test",
        path: "/metadata/resourceVersion",
        value: "43",
      });
      expect(retryBody.find((op) => op.path === "/data")?.value).toEqual(
        encodeData({ key: "new" }),
      );
    });
  });

  describe("listManagedSecrets", () => {
    it("queries with the managed-by and instance label selector", async () => {
      mockListSecretForAllNamespaces.mockResolvedValue({ items: [] });

      await client.listManagedSecrets();

      expect(mockListSecretForAllNamespaces.mock.calls[0][0]).toEqual({
        labelSelector: `app.kubernetes.io/managed-by=kubernetes-secrets-cloud-sync,cloudsync.devopsplaybook.io/instance=${instanceIdForPrefix(config.ANNOTATION_PREFIX)}`,
        limit: 500,
        _continue: undefined,
      });
    });

    it("returns managed secrets with their source name", async () => {
      mockListSecretForAllNamespaces.mockResolvedValue({
        items: [
          {
            metadata: {
              namespace: "default",
              name: "cloudsync-secret-a",
              annotations: {
                "cloudsync.devopsplaybook.io/source-name": "prod/secret-a",
              },
            },
          },
          {
            metadata: {
              namespace: "production",
              name: "cloudsync-secret-b",
            },
          },
        ],
      });

      const result = await client.listManagedSecrets();
      expect(result).toEqual([
        {
          namespace: "default",
          name: "cloudsync-secret-a",
          sourceName: "prod/secret-a",
        },
        {
          namespace: "production",
          name: "cloudsync-secret-b",
          sourceName: undefined,
        },
      ]);
    });

    it("filters out secrets without namespace or name", async () => {
      mockListSecretForAllNamespaces.mockResolvedValue({
        items: [
          { metadata: { namespace: "default", name: "valid-secret" } },
          { metadata: {} },
          { metadata: { namespace: "", name: "" } },
        ],
      });

      const result = await client.listManagedSecrets();
      expect(result).toHaveLength(1);
      expect(result[0]).toEqual({
        namespace: "default",
        name: "valid-secret",
        sourceName: undefined,
      });
    });

    it("requests partial metadata so payloads are not downloaded", async () => {
      mockListSecretForAllNamespaces.mockResolvedValue({
        items: [],
        metadata: {},
      });

      await client.listManagedSecrets();

      const options = mockListSecretForAllNamespaces.mock.calls[0][1];
      const middleware = options.middleware[options.middleware.length - 1];
      const request = {
        setHeaderParam: jest.fn(),
        setSignal: jest.fn(),
      };
      await middleware.pre(request).toPromise();

      expect(request.setHeaderParam).toHaveBeenCalledWith(
        "Accept",
        PARTIAL_METADATA_ACCEPT,
      );
    });

    it("paginates the cluster-wide secret list with limit and _continue", async () => {
      mockListSecretForAllNamespaces
        .mockResolvedValueOnce({
          items: [
            {
              metadata: {
                namespace: "default",
                name: "cloudsync-a",
                labels: {
                  "app.kubernetes.io/managed-by":
                    "kubernetes-secrets-cloud-sync",
                },
                annotations: {
                  "cloudsync.devopsplaybook.io/data-hash": "hash-a",
                },
                resourceVersion: "11",
              },
            },
          ],
          metadata: { _continue: "tok" },
        })
        .mockResolvedValueOnce({
          items: [{ metadata: { namespace: "default", name: "cloudsync-b" } }],
          metadata: {},
        });

      const result = await client.listManagedSecrets();

      expect(result.map((secret) => secret.name)).toEqual([
        "cloudsync-a",
        "cloudsync-b",
      ]);
      expect(result[0]).toEqual({
        namespace: "default",
        name: "cloudsync-a",
        sourceName: undefined,
        labels: {
          "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
        },
        dataHash: "hash-a",
        resourceVersion: "11",
      });
      expect(mockListSecretForAllNamespaces).toHaveBeenCalledTimes(2);
      expect(mockListSecretForAllNamespaces.mock.calls[0][0]).toEqual({
        labelSelector: `app.kubernetes.io/managed-by=kubernetes-secrets-cloud-sync,cloudsync.devopsplaybook.io/instance=${instanceIdForPrefix(config.ANNOTATION_PREFIX)}`,
        limit: 500,
        _continue: undefined,
      });
      expect(mockListSecretForAllNamespaces.mock.calls[1][0]).toEqual({
        labelSelector: `app.kubernetes.io/managed-by=kubernetes-secrets-cloud-sync,cloudsync.devopsplaybook.io/instance=${instanceIdForPrefix(config.ANNOTATION_PREFIX)}`,
        limit: 500,
        _continue: "tok",
      });
    });
  });

  describe("deleteSecret", () => {
    it("should delete the specified secret", async () => {
      mockDeleteNamespacedSecret.mockResolvedValue({});

      await client.deleteSecret("default", "cloudsync-old-secret");

      expect(mockDeleteNamespacedSecret.mock.calls[0][0]).toEqual({
        namespace: "default",
        name: "cloudsync-old-secret",
      });
    });

    it("should handle 404 gracefully when secret is already gone", async () => {
      mockDeleteNamespacedSecret.mockRejectedValue(NOT_FOUND);

      await expect(
        client.deleteSecret("default", "already-deleted"),
      ).resolves.toBeUndefined();
    });

    it("should throw if delete fails with non-404 error", async () => {
      mockDeleteNamespacedSecret.mockRejectedValue(
        Object.assign(new Error("Forbidden"), { code: 403 }),
      );

      await expect(
        client.deleteSecret("default", "no-permission"),
      ).rejects.toThrow("Forbidden");
    });
  });

  describe("retries, timeouts and abort", () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it("retries a 429 response honoring Retry-After", async () => {
      jest.useFakeTimers();
      config.K8S_RETRY_MAX_ATTEMPTS = 3;
      client = new KubernetesClient(config);
      mockReadNamespacedSecret
        .mockRejectedValueOnce(
          Object.assign(new Error("Too Many Requests"), {
            code: 429,
            headers: { "retry-after": "0" },
          }),
        )
        .mockRejectedValueOnce(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      const promise = client.upsertSecret("default", "my-secret", {
        key: "value",
      });
      await jest.advanceTimersByTimeAsync(1);
      await expect(promise).resolves.toBe("created");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("retries 5xx and gives up after K8S_RETRY_MAX_ATTEMPTS", async () => {
      jest.useFakeTimers();
      config.K8S_RETRY_MAX_ATTEMPTS = 3;
      client = new KubernetesClient(config);
      mockReadNamespacedSecret.mockRejectedValue(
        Object.assign(new Error("Service Unavailable"), { code: 503 }),
      );

      const promise = client.upsertSecret("default", "my-secret", {
        key: "value",
      });
      const assertion = expect(promise).rejects.toThrow("Service Unavailable");
      await jest.advanceTimersByTimeAsync(10_000);
      await assertion;
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(3);
    });

    it("does not retry 4xx responses", async () => {
      mockReadNamespacedSecret.mockRejectedValue(
        Object.assign(new Error("Forbidden"), { code: 403 }),
      );

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Forbidden");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("never retries a create", async () => {
      jest.useFakeTimers();
      config.K8S_RETRY_MAX_ATTEMPTS = 3;
      client = new KubernetesClient(config);
      mockReadNamespacedSecret.mockRejectedValue(NOT_FOUND);
      mockCreateNamespacedSecret.mockRejectedValue(
        Object.assign(new Error("Service Unavailable"), { code: 503 }),
      );

      await expect(
        client.upsertSecret("default", "my-secret", { key: "value" }),
      ).rejects.toThrow("Service Unavailable");
      expect(mockCreateNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("times out a hung Kubernetes request", async () => {
      jest.useFakeTimers();
      config.K8S_REQUEST_TIMEOUT_MS = 1_000;
      config.K8S_RETRY_MAX_ATTEMPTS = 1;
      client = new KubernetesClient(config);
      mockReadNamespacedSecret.mockReturnValue(new Promise(() => {}));

      const promise = client.upsertSecret("default", "my-secret", {
        key: "value",
      });
      const assertion = expect(promise).rejects.toThrow(
        "Kubernetes read secret timed out after 1000ms",
      );
      await jest.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("retries once after a request timeout", async () => {
      jest.useFakeTimers();
      config.K8S_REQUEST_TIMEOUT_MS = 1_000;
      config.K8S_RETRY_MAX_ATTEMPTS = 2;
      client = new KubernetesClient(config);
      mockReadNamespacedSecret
        .mockReturnValueOnce(new Promise(() => {}))
        .mockRejectedValueOnce(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      const promise = client.upsertSecret("default", "my-secret", {
        key: "value",
      });
      await jest.advanceTimersByTimeAsync(5_000);
      await expect(promise).resolves.toBe("created");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(2);
    });

    it("aborts in-flight requests when the cycle signal aborts", async () => {
      mockReadNamespacedSecret.mockReturnValue(new Promise(() => {}));
      const controller = new AbortController();

      const promise = client.upsertSecret(
        "default",
        "my-secret",
        { key: "value" },
        undefined,
        controller.signal,
      );
      controller.abort(new Error("sync cycle deadline"));

      await expect(promise).rejects.toThrow("sync cycle deadline");
      expect(mockReadNamespacedSecret).toHaveBeenCalledTimes(1);
    });

    it("hands the client an Observable-based middleware for the abort signal", async () => {
      mockListNamespace.mockResolvedValue({ items: [] });
      const controller = new AbortController();

      await client.getNamespaceSyncRequests(undefined, controller.signal);

      const options = mockListNamespace.mock.calls[0][1];
      expect(options.middlewareMergeStrategy).toBe("append");
      const middleware =
        options.middleware[options.middleware.length - 1];
      const request = { setSignal: jest.fn() };
      const preResult = middleware.pre(request);

      // @kubernetes/client-node calls toPromise() on middleware results.
      expect(typeof preResult.toPromise).toBe("function");
      await expect(preResult.toPromise()).resolves.toBe(request);
      expect(request.setSignal).toHaveBeenCalledWith(controller.signal);

      const response = { httpStatusCode: 200 };
      await expect(middleware.post(response).toPromise()).resolves.toBe(
        response,
      );
    });
  });

  describe("log noise and tracing", () => {
    interface FakeSpan {
      setAttribute: jest.Mock;
      recordException: jest.Mock;
      setStatus: jest.Mock;
      end: jest.Mock;
    }

    let spans: FakeSpan[];
    let tracer: { startSpan: jest.Mock; shutdown: jest.Mock };

    beforeEach(() => {
      spans = [];
      tracer = {
        startSpan: jest.fn(() => {
          const span: FakeSpan = {
            setAttribute: jest.fn(),
            recordException: jest.fn(),
            setStatus: jest.fn(),
            end: jest.fn(),
          };
          spans.push(span);
          return span;
        }),
        shutdown: jest.fn(async () => undefined),
      };
      OTelSetTracer(tracer as never);
    });

    afterEach(() => {
      OTelSetTracer(undefined as never);
      jest.restoreAllMocks();
    });

    it("does not emit one info line per annotated namespace", async () => {
      const logs: string[] = [];
      jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
      mockListNamespace.mockResolvedValue({
        items: [
          {
            metadata: {
              name: "default",
              annotations: {
                "secrets.cloudsync.devopsplaybook.io/alibaba-kms": "secret-a",
              },
            },
          },
        ],
      });

      await client.getNamespaceSyncRequests();

      expect(
        logs.some((line) => line.includes("found 1 sync annotation")),
      ).toBe(false);
    });

    it("wraps the namespace listing in a span", async () => {
      mockListNamespace.mockResolvedValue({ items: [] });

      await client.getNamespaceSyncRequests();

      expect(tracer.startSpan).toHaveBeenCalledWith(
        "k8s-list-namespaces",
        undefined,
        { kind: expect.anything() },
      );
      expect(spans[0].end).toHaveBeenCalled();
    });

    it("records a failed namespace listing as a span exception", async () => {
      mockListNamespace.mockRejectedValue(new Error("API down"));

      await expect(client.getNamespaceSyncRequests()).rejects.toThrow(
        "API down",
      );
      expect(spans[0].recordException).toHaveBeenCalledWith(expect.any(Error));
      expect(spans[0].end).toHaveBeenCalled();
    });

    it("emits child spans for secret get and create", async () => {
      mockReadNamespacedSecret.mockRejectedValue(NOT_FOUND);
      mockCreateNamespacedSecret.mockResolvedValue({});

      await client.upsertSecret("default", "my-secret", { key: "value" });

      const names = tracer.startSpan.mock.calls.map((call) => call[0]);
      expect(names).toEqual(
        expect.arrayContaining(["k8s-get-secret", "k8s-create-secret"]),
      );
      expect(spans.every((span) => span.end.mock.calls.length === 1)).toBe(
        true,
      );
    });

    it("wraps managed secret listing and deletion in spans", async () => {
      mockListSecretForAllNamespaces.mockResolvedValue({ items: [] });
      mockDeleteNamespacedSecret.mockResolvedValue({});

      await client.listManagedSecrets();
      await client.deleteSecret("default", "cloudsync-old");

      const names = tracer.startSpan.mock.calls.map((call) => call[0]);
      expect(names).toContain("k8s-list-secrets");
      expect(names).toContain("k8s-delete-secret");
    });
  });
});
