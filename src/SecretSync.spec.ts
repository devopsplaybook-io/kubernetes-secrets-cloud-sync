import { SecretSync } from "./SecretSync";
import { SecretSource } from "./sources/SecretSource";
import { NamespaceSyncRequest } from "./types";
import { KubernetesClient } from "./KubernetesClient";
import { Config } from "./Config";
import { OTelSetTracer } from "./OTelContext";

describe("SecretSync", () => {
  // Mock dependencies
  const mockGetNamespaceSyncRequests = jest.fn<
    Promise<NamespaceSyncRequest[]>,
    [unknown, unknown]
  >();
  const mockUpsertSecret = jest.fn();
  const mockListManagedSecrets = jest.fn();
  const mockDeleteSecret = jest.fn();
  const mockSecretNamePrefix = "cloudsync-";

  const mockK8sClient = {
    getNamespaceSyncRequests: mockGetNamespaceSyncRequests,
    upsertSecret: mockUpsertSecret,
    listManagedSecrets: mockListManagedSecrets,
    deleteSecret: mockDeleteSecret,
    secretNamePrefix: mockSecretNamePrefix,
    instanceId: "abcd1234",
  };

  // Mock secret sources
  const mockSourceA: jest.Mocked<Required<SecretSource>> = {
    providerName: "alibaba-kms",
    init: jest.fn(),
    fetchSecret: jest.fn(),
    isAvailable: jest.fn(),
    beginCycle: jest.fn(),
    endCycle: jest.fn(),
  };

  const mockSourceB: jest.Mocked<Required<SecretSource>> = {
    providerName: "aws-secretsmanager",
    init: jest.fn(),
    fetchSecret: jest.fn(),
    isAvailable: jest.fn(),
    beginCycle: jest.fn(),
    endCycle: jest.fn(),
  };

  // Mock config
  const createMockConfig = (
    deleteOrphans: boolean = false,
    overrides: Partial<Config> = {},
  ): Partial<Config> => {
    const base: Partial<Config> = {
      DELETE_ORPHANED_SECRETS: deleteOrphans,
      ORPHAN_CLEANUP_DRY_RUN: false,
      ORPHAN_CLEANUP_MAX_DELETIONS: 50,
      SYNC_FETCH_CONCURRENCY: 4,
      SYNC_WRITE_CONCURRENCY: 4,
      SYNC_MAX_SECRETS_PER_ANNOTATION: 100,
      ...overrides,
    };
    // Cycles read a frozen snapshot; keep the mock's snapshot independent so a
    // mid-cycle mutation of the live config is observable in tests.
    base.snapshot = jest.fn(() => Object.freeze({ ...base }) as Config);
    return base;
  };

  // A config literal that also supports the per-cycle snapshot contract.
  const withSnapshot = (config: Record<string, unknown>): Config =>
    ({
      ...config,
      snapshot: () => Object.freeze({ ...config }) as unknown as Config,
    }) as unknown as Config;

  beforeEach(() => {
    jest.resetAllMocks();
    mockSourceA.isAvailable.mockReturnValue(true);
    mockSourceB.isAvailable.mockReturnValue(true);
    mockUpsertSecret.mockResolvedValue("updated");
    // The write phase now seeds from a per-cycle managed-secret metadata list.
    mockListManagedSecrets.mockResolvedValue([]);
  });

  describe("runSync", () => {
    it("should sync secrets from all namespaces with annotations", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value1" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockGetNamespaceSyncRequests).toHaveBeenCalledTimes(1);
      expect(mockSourceA.fetchSecret).toHaveBeenCalledWith("secret-a", {
        signal: expect.anything(),
        config: expect.anything(),
      });
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "default",
        "secret-a",
        { key: "value1" },
        undefined,
        expect.anything(),
        undefined,
      );
    });

    it("should handle multiple namespaces and multiple providers", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a", "secret-b"] },
          ],
        },
        {
          namespace: "production",
          annotations: [
            {
              provider: "aws-secretsmanager",
              secretNames: ["prod-db-pass"],
            },
          ],
        },
      ]);

      mockSourceA.fetchSecret
        .mockResolvedValueOnce({
          provider: "alibaba-kms",
          secretName: "secret-a",
          data: { key: "val-a" },
        })
        .mockResolvedValueOnce({
          provider: "alibaba-kms",
          secretName: "secret-b",
          data: { key: "val-b" },
        });

      mockSourceB.fetchSecret.mockResolvedValue({
        provider: "aws-secretsmanager",
        secretName: "prod-db-pass",
        data: { password: "p@ss" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockUpsertSecret).toHaveBeenCalledTimes(3);
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "default",
        "secret-a",
        { key: "val-a" },
        undefined,
        expect.anything(),
        undefined,
      );
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "default",
        "secret-b",
        { key: "val-b" },
        undefined,
        expect.anything(),
        undefined,
      );
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "production",
        "prod-db-pass",
        { password: "p@ss" },
        undefined,
        expect.anything(),
        undefined,
      );
    });

    it("should skip providers that are not available", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
            { provider: "aws-secretsmanager", secretNames: ["secret-b"] },
          ],
        },
      ]);

      mockSourceA.isAvailable.mockReturnValue(true);
      mockSourceB.isAvailable.mockReturnValue(false);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledWith("secret-a", {
        signal: expect.anything(),
        config: expect.anything(),
      });
      expect(mockSourceB.fetchSecret).not.toHaveBeenCalled();
      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      expect(result.unavailableProviders).toEqual(["aws-secretsmanager"]);
      expect(result.secrets).toBe(1);
      expect(result.requestedSecrets).toBe(2);
      expect(result.skippedSecrets).toBe(1);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
    });

    it("should count an unknown provider as a configuration error", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "unknown-provider", secretNames: ["secret-x"] },
          ],
        },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(mockSourceA.fetchSecret).not.toHaveBeenCalled();
      expect(mockUpsertSecret).not.toHaveBeenCalled();
      expect(result.unknownProviders).toEqual(["unknown-provider"]);
      expect(result.secrets).toBe(0);
      expect(result.requestedSecrets).toBe(1);
      expect(result.skippedSecrets).toBe(1);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
    });

    it("should reject a provider not permitted by the namespace allow-list", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
            { provider: "aws-secretsmanager", secretNames: ["secret-b"] },
          ],
          allowedSources: ["alibaba-kms"],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(1);
      expect(mockSourceB.fetchSecret).not.toHaveBeenCalled();
      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "default",
        "secret-a",
        { key: "value" },
        undefined,
        expect.anything(),
        undefined,
      );
      expect(result.disallowedProviders).toEqual(["aws-secretsmanager"]);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
      expect(result.requestedSecrets).toBe(2);
      expect(result.secrets).toBe(1);
      expect(result.skippedSecrets).toBe(1);
      expect(result.succeededSecrets).toBe(1);
    });

    it("should deny every annotation when the allow-list is empty", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
          allowedSources: [],
        },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(mockSourceA.fetchSecret).not.toHaveBeenCalled();
      expect(mockUpsertSecret).not.toHaveBeenCalled();
      expect(result.disallowedProviders).toEqual(["alibaba-kms"]);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
      expect(result.requestedSecrets).toBe(1);
      expect(result.secrets).toBe(0);
      expect(result.skippedSecrets).toBe(1);
    });

    it("should warn about an unknown allow-list entry without failing the namespace", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
          allowedSources: ["alibaba-kms", "ghost-source"],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });

      const warn = jest
        .spyOn(console, "warn")
        .mockImplementation(() => undefined);
      try {
        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig() as Config,
        );
        const result = await sync.runSync();

        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('unknown source "ghost-source"'),
        );
        expect(result.errors).toBe(0);
        expect(result.disallowedProviders).toEqual([]);
        expect(result.failedNamespaces).toEqual([]);
        expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
      }
    });

    it("should not orphan a managed Secret whose source became disallowed", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
            { provider: "aws-secretsmanager", secretNames: ["secret-b"] },
          ],
          allowedSources: ["alibaba-kms"],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-secret-a" },
        { namespace: "default", name: "cloudsync-secret-b" },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig(true) as Config,
      );
      await sync.runSync();

      // secret-b stays in the expected set because its annotation is still
      // present, even though the allow-list blocked the fetch.
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it("should gracefully handle errors when namespace listing fails", async () => {
      mockGetNamespaceSyncRequests.mockRejectedValue(
        new Error("API connection failed"),
      );

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      // Should not throw, and must report the failed listing.
      const result = await sync.runSync();
      expect(result.namespaceListSucceeded).toBe(false);
      expect(result.namespaces).toBe(0);
      expect(result.errors).toBe(1);
      expect(result.secrets).toBe(0);
      expect(result.failedNamespaces).toEqual([]);
      expect(mockUpsertSecret).not.toHaveBeenCalled();
    });

    it("should gracefully handle errors when fetchSecret fails", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
        },
      ]);

      mockSourceA.fetchSecret.mockRejectedValue(
        new Error("KMS service unavailable"),
      );

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();
      expect(result.succeededSecrets).toBe(0);
      expect(result.failedNamespaces).toEqual(["default"]);
      // Should not attempt to upsert if fetch failed
      expect(mockUpsertSecret).not.toHaveBeenCalled();
    });

    it("should gracefully handle errors when upsertSecret fails", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });

      mockUpsertSecret.mockRejectedValue(new Error("K8s API error"));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();
      expect(result.succeededSecrets).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
      expect(result.errors).toBe(1);
    });

    it("should delete orphaned secrets when DELETE_ORPHANED_SECRETS is true", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["active-secret"] },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "active-secret",
        data: { key: "value" },
      });

      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-active-secret" },
        { namespace: "default", name: "cloudsync-orphaned-secret" },
      ]);

      mockUpsertSecret.mockResolvedValue(undefined);
      mockDeleteSecret.mockResolvedValue(undefined);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(true) as Config,
      );
      await sync.runSync();

      // Should delete the orphaned secret but not the active one
      expect(mockDeleteSecret).toHaveBeenCalledWith(
        "default",
        "cloudsync-orphaned-secret",
        undefined,
        expect.anything(),
      );
      expect(mockDeleteSecret).toHaveBeenCalledTimes(1);
    });

    it("should prune when DELETE_ORPHANED_SECRETS is string true", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue([]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({ DELETE_ORPHANED_SECRETS: "true" }),
      );
      await sync.runSync();

      expect(mockListManagedSecrets).toHaveBeenCalled();
    });

    it("should prune when DELETE_ORPHANED_SECRETS is string 1", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue([]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({ DELETE_ORPHANED_SECRETS: "1" }),
      );
      await sync.runSync();

      expect(mockListManagedSecrets).toHaveBeenCalled();
    });

    it("should skip orphan cleanup when DELETE_ORPHANED_SECRETS is false", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(false) as Config,
      );
      await sync.runSync();

      expect(mockListManagedSecrets).not.toHaveBeenCalled();
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it("should skip orphan cleanup when namespace listing failed", async () => {
      mockGetNamespaceSyncRequests.mockRejectedValue(new Error("API error"));
      mockListManagedSecrets.mockResolvedValue([]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(true) as Config,
      );
      await sync.runSync();

      // Should not list secrets for orphan cleanup since namespace listing failed
      expect(mockListManagedSecrets).not.toHaveBeenCalled();
    });

    it("should gracefully handle orphan deletion failures", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["active-secret"] },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "active-secret",
        data: { key: "value" },
      });

      mockUpsertSecret.mockResolvedValue(undefined);

      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-orphaned" },
      ]);

      mockDeleteSecret.mockRejectedValue(new Error("Delete failed"));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(true) as Config,
      );
      // Should not throw, just log the error
      const result = await sync.runSync();
      expect(result.namespaceListSucceeded).toBe(true);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual([]);
    });

    it("should skip colliding secret names while syncing the others", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "alibaba-kms",
              secretNames: ["prod/app/db", "prod-app-db", "safe-secret"],
            },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => ({
        provider: "alibaba-kms",
        secretName,
        data: { key: "value" },
      }));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "default",
        "safe-secret",
        { key: "value" },
        undefined,
        expect.anything(),
        undefined,
      );
    });

    it("should fetch a duplicate secret once and write it per namespace", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["shared", "a-only"] },
          ],
        },
        {
          namespace: "ns-b",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["shared", "b-only"] },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => ({
        provider: "alibaba-kms",
        secretName,
        data: { key: secretName },
      }));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(3);
      expect(
        mockSourceA.fetchSecret.mock.calls.map((call) => call[0]).sort(),
      ).toEqual(["a-only", "b-only", "shared"]);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(4);
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "ns-a",
        "shared",
        { key: "shared" },
        undefined,
        expect.anything(),
        undefined,
      );
      expect(mockUpsertSecret).toHaveBeenCalledWith(
        "ns-b",
        "shared",
        { key: "shared" },
        undefined,
        expect.anything(),
        undefined,
      );
      expect(mockSourceA.beginCycle).toHaveBeenCalledTimes(1);
      expect(
        (mockSourceA.beginCycle.mock.calls[0][0] as string[]).sort(),
      ).toEqual(["a-only", "b-only", "shared"]);
      expect(mockSourceA.endCycle).toHaveBeenCalledTimes(1);
    });

    it("should fetch the same name once per provider", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [{ provider: "alibaba-kms", secretNames: ["shared"] }],
        },
        {
          namespace: "ns-b",
          annotations: [
            { provider: "aws-secretsmanager", secretNames: ["shared"] },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "shared",
        data: { key: "a" },
      });
      mockSourceB.fetchSecret.mockResolvedValue({
        provider: "aws-secretsmanager",
        secretName: "shared",
        data: { key: "b" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(1);
      expect(mockSourceB.fetchSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(2);
      expect(mockSourceA.beginCycle).toHaveBeenCalledWith(["shared"], {
        signal: expect.anything(),
        config: expect.anything(),
      });
      expect(mockSourceB.beginCycle).toHaveBeenCalledWith(["shared"], {
        signal: expect.anything(),
        config: expect.anything(),
      });
    });

    it("should cache a failed fetch and still write the other secrets", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["broken", "fine"] },
          ],
        },
        {
          namespace: "ns-b",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["broken", "fine"] },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => {
        if (secretName === "broken") {
          throw new Error("fetch failed");
        }
        return {
          provider: "alibaba-kms",
          secretName,
          data: { key: secretName },
        };
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      // One attempt per unique name, not per reference.
      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(2);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(2);
      expect(
        mockUpsertSecret.mock.calls.every((call) => call[1] === "fine"),
      ).toBe(true);
    });

    it("should call endCycle even when writes fail", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      mockUpsertSecret.mockRejectedValue(new Error("K8s API error"));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockSourceA.endCycle).toHaveBeenCalledTimes(1);
    });

    it("should not fetch colliding secret names", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "alibaba-kms",
              secretNames: ["prod/app/db", "prod-app-db", "safe-secret"],
            },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "safe-secret",
        data: { key: "value" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(1);
      expect(mockSourceA.fetchSecret).toHaveBeenCalledWith("safe-secret", {
        signal: expect.anything(),
        config: expect.anything(),
      });
      expect(mockSourceA.beginCycle).toHaveBeenCalledWith(["safe-secret"], {
        signal: expect.anything(),
        config: expect.anything(),
      });
      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
    });

    it("should respect the fetch concurrency limit", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "alibaba-kms",
              secretNames: Array.from({ length: 6 }, (_, i) => `secret-${i}`),
            },
          ],
        },
      ]);

      let inFlight = 0;
      let maxInFlight = 0;
      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return {
          provider: "alibaba-kms",
          secretName,
          data: { key: secretName },
        };
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(false, { SYNC_FETCH_CONCURRENCY: 2 }) as Config,
      );
      await sync.runSync();

      expect(maxInFlight).toBe(2);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(6);
    });

    it("should respect the write concurrency limit", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "alibaba-kms",
              secretNames: Array.from({ length: 6 }, (_, i) => `secret-${i}`),
            },
          ],
        },
      ]);

      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => ({
        provider: "alibaba-kms",
        secretName,
        data: { key: secretName },
      }));

      let inFlight = 0;
      let maxInFlight = 0;
      mockUpsertSecret.mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        return "updated";
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(false, { SYNC_WRITE_CONCURRENCY: 2 }) as Config,
      );
      await sync.runSync();

      expect(maxInFlight).toBe(2);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(6);
    });

    it("should match the measured workload shape", async () => {
      const uniqueNames = Array.from({ length: 47 }, (_, i) => `secret-${i}`);
      const requests: NamespaceSyncRequest[] = [];
      let references = 0;
      for (let namespaceIndex = 0; namespaceIndex < 13; namespaceIndex++) {
        const count = namespaceIndex < 2 ? 7 : 6;
        const secretNames = Array.from(
          { length: count },
          (_, offset) => uniqueNames[(namespaceIndex * 4 + offset) % 47],
        );
        requests.push({
          namespace: `ns-${namespaceIndex}`,
          annotations: [{ provider: "alibaba-kms", secretNames }],
        });
        references += count;
      }
      expect(references).toBe(80);

      mockGetNamespaceSyncRequests.mockResolvedValue(requests);
      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => ({
        provider: "alibaba-kms",
        secretName,
        data: { key: secretName },
      }));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(47);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(80);
      const fetched = new Set(
        mockSourceA.fetchSecret.mock.calls.map((call) => call[0]),
      );
      expect(fetched.size).toBe(47);
      expect(mockSourceA.beginCycle).toHaveBeenCalledTimes(1);
      expect(
        (mockSourceA.beginCycle.mock.calls[0][0] as string[]).length,
      ).toBe(47);
    });

    it("should list orphan candidates but delete nothing on dry run", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-orphan" },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({
          DELETE_ORPHANED_SECRETS: true,
          ORPHAN_CLEANUP_DRY_RUN: true,
          ORPHAN_CLEANUP_MAX_DELETIONS: 50,
        }),
      );
      await sync.runSync();

      expect(mockListManagedSecrets).toHaveBeenCalled();
      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it("should delete nothing when orphans exceed the max deletions threshold", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-orphan-1" },
        { namespace: "default", name: "cloudsync-orphan-2" },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({
          DELETE_ORPHANED_SECRETS: true,
          ORPHAN_CLEANUP_DRY_RUN: false,
          ORPHAN_CLEANUP_MAX_DELETIONS: 1,
        }),
      );
      const result = await sync.runSync();

      expect(mockDeleteSecret).not.toHaveBeenCalled();
      expect(result.cleanupAborted).toBe(true);
      expect(result.errors).toBe(1);
    });

    it("should delete orphans when below the max deletions threshold", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-orphan-1" },
        { namespace: "default", name: "cloudsync-orphan-2" },
      ]);
      mockDeleteSecret.mockResolvedValue(undefined);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({
          DELETE_ORPHANED_SECRETS: true,
          ORPHAN_CLEANUP_DRY_RUN: false,
          ORPHAN_CLEANUP_MAX_DELETIONS: 5,
        }),
      );
      await sync.runSync();

      expect(mockDeleteSecret).toHaveBeenCalledTimes(2);
    });

    it("should keep managed secrets matched through their source-name annotation", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "aws-secretsmanager",
              secretNames: ["prod/my-app/database"],
            },
          ],
        },
      ]);

      mockSourceB.fetchSecret.mockResolvedValue({
        provider: "aws-secretsmanager",
        secretName: "prod/my-app/database",
        data: { password: "p@ss" },
      });

      mockListManagedSecrets.mockResolvedValue([
        {
          namespace: "default",
          name: "cloudsync-prod-my-app-database",
          sourceName: "prod/my-app/database",
        },
      ]);
      mockUpsertSecret.mockResolvedValue(undefined);
      mockDeleteSecret.mockResolvedValue(undefined);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceB],
        createMockConfig(true) as Config,
      );
      await sync.runSync();

      expect(mockDeleteSecret).not.toHaveBeenCalled();
    });

    it("seeds upserts with managed metadata for listed targets only", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a", "secret-b"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockImplementation(
        async (secretName: string) => ({
          provider: "alibaba-kms",
          secretName,
          data: { key: secretName },
        }),
      );
      const known = {
        namespace: "default",
        name: "cloudsync-secret-a",
        sourceName: "secret-a",
        labels: {
          "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
        },
        dataHash: "abcd",
        resourceVersion: "7",
      };
      mockListManagedSecrets.mockResolvedValue([known]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      const callA = mockUpsertSecret.mock.calls.find(
        (call) => call[1] === "secret-a",
      );
      const callB = mockUpsertSecret.mock.calls.find(
        (call) => call[1] === "secret-b",
      );
      expect(callA?.[5]).toEqual(known);
      expect(callB?.[5]).toBeUndefined();
    });

    it("bypasses the data-hash fast path every Nth cycle when configured", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      const known = {
        namespace: "default",
        name: "cloudsync-secret-a",
        sourceName: "secret-a",
        labels: {
          "app.kubernetes.io/managed-by": "kubernetes-secrets-cloud-sync",
        },
        dataHash: "abcd",
        resourceVersion: "7",
      };
      mockListManagedSecrets.mockResolvedValue([known]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(false, {
          SYNC_FULL_VERIFY_EVERY_N_CYCLES: 2,
        } as Partial<Config>) as Config,
      );

      await sync.runSync();
      await sync.runSync();
      await sync.runSync();

      expect(mockUpsertSecret).toHaveBeenCalledTimes(3);
      expect(mockUpsertSecret.mock.calls[0][5]).toEqual(known);
      expect(mockUpsertSecret.mock.calls[1][5]).toBeUndefined();
      expect(mockUpsertSecret.mock.calls[2][5]).toEqual(known);
    });

    it("runs a full verification on the first cycle when N is 1", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      mockListManagedSecrets.mockResolvedValue([
        {
          namespace: "default",
          name: "cloudsync-secret-a",
          dataHash: "abcd",
          resourceVersion: "7",
        },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(false, {
          SYNC_FULL_VERIFY_EVERY_N_CYCLES: 1,
        } as Partial<Config>) as Config,
      );
      const result = await sync.runSync();

      expect(result.errors).toBe(0);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertSecret.mock.calls[0][5]).toBeUndefined();
      expect(mockListManagedSecrets).not.toHaveBeenCalled();
    });

    it("lists managed secrets once per cycle and reuses it for cleanup", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      mockListManagedSecrets.mockResolvedValue([
        { namespace: "default", name: "cloudsync-secret-a" },
        { namespace: "default", name: "cloudsync-orphan" },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig(true) as Config,
      );
      await sync.runSync();

      expect(mockListManagedSecrets).toHaveBeenCalledTimes(1);
      expect(mockDeleteSecret).toHaveBeenCalledTimes(1);
      expect(mockDeleteSecret).toHaveBeenCalledWith(
        "default",
        "cloudsync-orphan",
        undefined,
        expect.anything(),
      );
    });

    it("falls back to a GET per target when the managed-secret list fails", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["secret-a"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });
      mockListManagedSecrets.mockRejectedValue(new Error("forbidden"));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(mockUpsertSecret).toHaveBeenCalledTimes(1);
      expect(mockUpsertSecret.mock.calls[0][5]).toBeUndefined();
      expect(result.errors).toBe(0);
    });

    it("bounds orphan delete concurrency", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([]);
      mockListManagedSecrets.mockResolvedValue(
        Array.from({ length: 6 }, (_, i) => ({
          namespace: "default",
          name: `cloudsync-orphan-${i}`,
        })),
      );

      let inFlight = 0;
      let maxInFlight = 0;
      mockDeleteSecret.mockImplementation(async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        withSnapshot({
          DELETE_ORPHANED_SECRETS: true,
          ORPHAN_CLEANUP_DRY_RUN: false,
          ORPHAN_CLEANUP_MAX_DELETIONS: 50,
          SYNC_WRITE_CONCURRENCY: 2,
        }),
      );
      await sync.runSync();

      expect(mockDeleteSecret).toHaveBeenCalledTimes(6);
      expect(maxInFlight).toBe(2);
    });

    it("stops deleting orphans and reports cleanupAborted when the deadline fires", async () => {
      jest.useFakeTimers();
      try {
        mockGetNamespaceSyncRequests.mockResolvedValue([]);
        mockListManagedSecrets.mockResolvedValue(
          Array.from({ length: 4 }, (_, i) => ({
            namespace: "default",
            name: `cloudsync-orphan-${i}`,
          })),
        );
        mockDeleteSecret.mockImplementation(
          (
            _namespace: string,
            _name: string,
            _span: unknown,
            signal?: AbortSignal,
          ) =>
            new Promise((_resolve, reject) => {
              signal?.addEventListener("abort", () => reject(signal.reason));
            }),
        );

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          withSnapshot({
            DELETE_ORPHANED_SECRETS: true,
            ORPHAN_CLEANUP_DRY_RUN: false,
            ORPHAN_CLEANUP_MAX_DELETIONS: 50,
            SYNC_WRITE_CONCURRENCY: 2,
            SYNC_CYCLE_TIMEOUT_SECONDS: 1,
          }),
        );
        const promise = sync.runSync();
        await jest.advanceTimersByTimeAsync(1_000);
        const result = await promise;

        expect(result.cleanupAborted).toBe(true);
        expect(mockDeleteSecret.mock.calls.length).toBeLessThan(4);
      } finally {
        jest.useRealTimers();
      }
    });

    it("propagates the cycle abort signal to providers and Kubernetes", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames: ["secret-a"] }],
        },
      ]);
      mockSourceA.fetchSecret.mockResolvedValue({
        provider: "alibaba-kms",
        secretName: "secret-a",
        data: { key: "value" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      await sync.runSync();

      expect(mockGetNamespaceSyncRequests.mock.calls[0][1]).toBeInstanceOf(
        AbortSignal,
      );
      expect(mockSourceA.beginCycle.mock.calls[0][1]).toEqual({
        signal: expect.any(AbortSignal),
        config: expect.anything(),
      });
      expect(mockSourceA.fetchSecret.mock.calls[0][1]).toEqual({
        signal: expect.any(AbortSignal),
        config: expect.anything(),
      });
      expect(mockUpsertSecret.mock.calls[0][4]).toBeInstanceOf(AbortSignal);
    });

    it("aborts the cycle and reports a failure when the deadline expires", async () => {
      jest.useFakeTimers();
      try {
        mockGetNamespaceSyncRequests.mockResolvedValue([
          {
            namespace: "default",
            annotations: [
              { provider: "alibaba-kms", secretNames: ["slow-secret"] },
            ],
          },
        ]);
        mockSourceA.fetchSecret.mockImplementation(
          (_secretName: string, options?: { signal?: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              options?.signal?.addEventListener("abort", () =>
                reject(options.signal?.reason),
              );
            }),
        );

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig(false, {
            SYNC_CYCLE_TIMEOUT_SECONDS: 1,
          }) as Config,
        );
        const promise = sync.runSync();
        await jest.advanceTimersByTimeAsync(1_000);
        const result = await promise;

        expect(result.deadlineExceeded).toBe(true);
        expect(result.errors).toBe(1);
        expect(result.succeededSecrets).toBe(0);
        expect(mockUpsertSecret).not.toHaveBeenCalled();
        expect(mockSourceA.endCycle).toHaveBeenCalledTimes(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it("uses one config snapshot per cycle despite a mid-cycle reload", async () => {
      const config = createMockConfig() as Config;
      // A reload lands while namespaces are being listed: tighten the cap and
      // enable orphan deletion on the live config.
      mockGetNamespaceSyncRequests.mockImplementation(async () => {
        const mutable = config as unknown as {
          SYNC_MAX_SECRETS_PER_ANNOTATION: number;
          DELETE_ORPHANED_SECRETS: boolean;
        };
        mutable.SYNC_MAX_SECRETS_PER_ANNOTATION = 1;
        mutable.DELETE_ORPHANED_SECRETS = true;
        return [
          {
            namespace: "default",
            annotations: [
              { provider: "alibaba-kms", secretNames: ["a", "b"] },
            ],
          },
        ];
      });
      mockSourceA.fetchSecret.mockImplementation(
        async (secretName: string) => ({
          provider: "alibaba-kms",
          secretName,
          data: { key: "value" },
        }),
      );

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        config,
      );
      const result = await sync.runSync();

      // The tightened cap (1) and enabled cleanup are not applied mid-cycle:
      // both names are still scheduled and synced, and cleanup never runs.
      expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(2);
      expect(mockUpsertSecret).toHaveBeenCalledTimes(2);
      expect(result.errors).toBe(0);
      expect(result.secrets).toBe(2);
      expect(result.succeededSecrets).toBe(2);
      expect(config.snapshot).toHaveBeenCalledTimes(1);
    });

    it("counts a deadline during namespace listing exactly once", async () => {
      jest.useFakeTimers();
      const logs: string[] = [];
      const logSpy = jest
        .spyOn(console, "error")
        .mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        });
      try {
        mockGetNamespaceSyncRequests.mockImplementation(
          (...args: unknown[]) => {
            const signal = args[1] as AbortSignal | undefined;
            return new Promise<NamespaceSyncRequest[]>((_resolve, reject) => {
              if (signal?.aborted) {
                reject(signal.reason);
                return;
              }
              signal?.addEventListener("abort", () => reject(signal?.reason));
            });
          },
        );

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig(false, {
            SYNC_CYCLE_TIMEOUT_SECONDS: 1,
          }) as Config,
        );
        const promise = sync.runSync();
        await jest.advanceTimersByTimeAsync(1_000);
        const result = await promise;

        expect(result.deadlineExceeded).toBe(true);
        expect(result.errors).toBe(1);
        // The deadline is logged once and never as a phase failure.
        const deadlineLogs = logs.filter((line) =>
          line.includes("deadline of 1s exceeded"),
        );
        expect(deadlineLogs).toHaveLength(1);
        expect(
          logs.some((line) => line.includes("failed during list namespaces")),
        ).toBe(false);
      } finally {
        logSpy.mockRestore();
        jest.useRealTimers();
      }
    });

    it("labels a cycle failure with the phase that failed", async () => {
      const logs: string[] = [];
      const logSpy = jest
        .spyOn(console, "error")
        .mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        });
      try {
        mockGetNamespaceSyncRequests.mockRejectedValue(new Error("API down"));

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig() as Config,
        );
        await sync.runSync();

        expect(
          logs.some((line) => line.includes("failed during list namespaces")),
        ).toBe(true);
      } finally {
        logSpy.mockRestore();
      }
    });

    describe("per-annotation secret cap", () => {
      const annotationFor = (secretNames: string[]) => [
        {
          namespace: "default",
          annotations: [{ provider: "alibaba-kms", secretNames }],
        },
      ];

      it("skips an over-limit annotation with a clear error", async () => {
        const logs: string[] = [];
        const logSpy = jest
          .spyOn(console, "error")
          .mockImplementation((...args: unknown[]) => {
            logs.push(args.map(String).join(" "));
          });
        try {
          mockGetNamespaceSyncRequests.mockResolvedValue(
            annotationFor(["a", "b", "c"]),
          );

          const sync = new SecretSync(
            mockK8sClient as unknown as KubernetesClient,
            [mockSourceA],
            createMockConfig(false, {
              SYNC_MAX_SECRETS_PER_ANNOTATION: 2,
            }) as Config,
          );
          const result = await sync.runSync();

          expect(mockSourceA.fetchSecret).not.toHaveBeenCalled();
          expect(mockUpsertSecret).not.toHaveBeenCalled();
          expect(result.errors).toBe(1);
          expect(result.failedNamespaces).toEqual(["default"]);
          expect(
            logs.some(
              (line) =>
                line.includes("SYNC_MAX_SECRETS_PER_ANNOTATION=2") &&
                line.includes("3 secret(s)"),
            ),
          ).toBe(true);
        } finally {
          logSpy.mockRestore();
        }
      });

      it("syncs an annotation exactly at the limit", async () => {
        mockGetNamespaceSyncRequests.mockResolvedValue(
          annotationFor(["a", "b"]),
        );
        mockSourceA.fetchSecret.mockImplementation(
          async (secretName: string) => ({
            provider: "alibaba-kms",
            secretName,
            data: { key: "value" },
          }),
        );

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig(false, {
            SYNC_MAX_SECRETS_PER_ANNOTATION: 2,
          }) as Config,
        );
        const result = await sync.runSync();

        expect(mockSourceA.fetchSecret).toHaveBeenCalledTimes(2);
        expect(mockUpsertSecret).toHaveBeenCalledTimes(2);
        expect(result.errors).toBe(0);
      });

      it("falls back to the default limit for invalid values", async () => {
        const secretNames = Array.from({ length: 101 }, (_, i) => `s${i}`);
        const logs: string[] = [];
        const logSpy = jest
          .spyOn(console, "error")
          .mockImplementation((...args: unknown[]) => {
            logs.push(args.map(String).join(" "));
          });
        try {
          mockGetNamespaceSyncRequests.mockResolvedValue(
            annotationFor(secretNames),
          );

          const sync = new SecretSync(
            mockK8sClient as unknown as KubernetesClient,
            [mockSourceA],
            createMockConfig(false, {
              SYNC_MAX_SECRETS_PER_ANNOTATION: 0,
            }) as Config,
          );
          const result = await sync.runSync();

          expect(mockSourceA.fetchSecret).not.toHaveBeenCalled();
          expect(result.errors).toBe(1);
          expect(
            logs.some((line) =>
              line.includes("SYNC_MAX_SECRETS_PER_ANNOTATION=100"),
            ),
          ).toBe(true);
        } finally {
          logSpy.mockRestore();
        }
      });
    });
  });

  describe("sync run result and spans", () => {
    it("reports counts and failed namespaces for a partial failure", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ok",
          annotations: [{ provider: "alibaba-kms", secretNames: ["good"] }],
        },
        {
          namespace: "bad",
          annotations: [{ provider: "alibaba-kms", secretNames: ["broken"] }],
        },
      ]);
      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => {
        if (secretName === "broken") {
          throw new Error("fetch failed");
        }
        return {
          provider: "alibaba-kms",
          secretName,
          data: { key: "value" },
        };
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(result).toMatchObject({
        namespaces: 2,
        secrets: 2,
        succeededSecrets: 1,
        errors: 1,
        failedNamespaces: ["bad"],
        namespaceListSucceeded: true,
      });
      expect(result.durationMs).toBeGreaterThanOrEqual(0);
    });

    it("marks every namespace referencing a failed fetch and leaves unrelated ones out", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["broken"] },
          ],
        },
        {
          namespace: "ns-b",
          annotations: [
            { provider: "alibaba-kms", secretNames: ["broken", "good"] },
          ],
        },
        {
          namespace: "ns-c",
          annotations: [
            { provider: "aws-secretsmanager", secretNames: ["other"] },
          ],
        },
      ]);
      mockSourceA.fetchSecret.mockImplementation(async (secretName: string) => {
        if (secretName === "broken") {
          throw new Error("fetch failed");
        }
        return {
          provider: "alibaba-kms",
          secretName,
          data: { key: "value" },
        };
      });
      mockSourceB.fetchSecret.mockResolvedValue({
        provider: "aws-secretsmanager",
        secretName: "other",
        data: { key: "value" },
      });

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA, mockSourceB],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect([...result.failedNamespaces].sort()).toEqual(["ns-a", "ns-b"]);
      expect(result.errors).toBe(1);
      expect(result.succeededSecrets).toBe(2);
    });

    it("counts a name collision as one error and marks the namespace", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [
            {
              provider: "alibaba-kms",
              secretNames: ["prod/app/db", "prod-app-db"],
            },
          ],
        },
      ]);

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(result.secrets).toBe(0);
      expect(result.requestedSecrets).toBe(2);
      expect(result.skippedSecrets).toBe(2);
      expect(result.succeededSecrets).toBe(0);
      expect(result.errors).toBe(1);
      expect(result.failedNamespaces).toEqual(["default"]);
      expect(mockSourceA.fetchSecret).not.toHaveBeenCalled();
    });

    it("calls beginCycle with the source as its receiver", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "default",
          annotations: [{ provider: "restic", secretNames: ["db"] }],
        },
      ]);

      const source: Required<SecretSource> = {
        providerName: "restic",
        init: jest.fn(),
        isAvailable: jest.fn().mockReturnValue(true),
        beginCycle: jest.fn(async function (this: unknown) {
          if (this !== source) {
            throw new TypeError("beginCycle lost its receiver");
          }
        }),
        endCycle: jest.fn(),
        fetchSecret: jest.fn().mockResolvedValue({
          provider: "restic",
          secretName: "db",
          data: { key: "value" },
        }),
      };

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [source],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(source.beginCycle).toHaveBeenCalledTimes(1);
      expect(result.errors).toBe(0);
      expect(result.failedNamespaces).toEqual([]);
      expect(result.succeededSecrets).toBe(1);
    });

    it("marks every namespace of a provider whose beginCycle failed", async () => {
      mockGetNamespaceSyncRequests.mockResolvedValue([
        {
          namespace: "ns-a",
          annotations: [{ provider: "alibaba-kms", secretNames: ["a"] }],
        },
        {
          namespace: "ns-b",
          annotations: [{ provider: "alibaba-kms", secretNames: ["b"] }],
        },
      ]);
      mockSourceA.beginCycle.mockRejectedValue(new Error("snapshot failed"));
      mockSourceA.fetchSecret.mockRejectedValue(new Error("snapshot failed"));

      const sync = new SecretSync(
        mockK8sClient as unknown as KubernetesClient,
        [mockSourceA],
        createMockConfig() as Config,
      );
      const result = await sync.runSync();

      expect(result.failedNamespaces).toEqual(["ns-a", "ns-b"]);
      expect(result.succeededSecrets).toBe(0);
      expect(result.errors).toBeGreaterThanOrEqual(3);
    });

    it("wraps the cycle in spans with result attributes", async () => {
      interface FakeSpan {
        setAttribute: jest.Mock;
        recordException: jest.Mock;
        setStatus: jest.Mock;
        end: jest.Mock;
      }
      const spans: Array<{ name: string; span: FakeSpan }> = [];
      const tracer = {
        startSpan: jest.fn((name: string) => {
          const span: FakeSpan = {
            setAttribute: jest.fn(),
            recordException: jest.fn(),
            setStatus: jest.fn(),
            end: jest.fn(),
          };
          spans.push({ name, span });
          return span;
        }),
        shutdown: jest.fn(async () => undefined),
      };
      OTelSetTracer(tracer as never);

      try {
        mockGetNamespaceSyncRequests.mockResolvedValue([
          {
            namespace: "default",
            annotations: [
              { provider: "alibaba-kms", secretNames: ["secret-a"] },
            ],
          },
        ]);
        mockSourceA.fetchSecret.mockResolvedValue({
          provider: "alibaba-kms",
          secretName: "secret-a",
          data: { key: "value" },
        });

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig() as Config,
        );
        await sync.runSync();

        const names = spans.map((entry) => entry.name);
        expect(names).toEqual(
          expect.arrayContaining([
            "sync-run",
            "source-begin-cycle",
            "source-fetch",
            "source-end-cycle",
          ]),
        );

        const root = spans.find((entry) => entry.name === "sync-run")!.span;
        expect(root.setAttribute).toHaveBeenCalledWith("sync.namespaces", 1);
        expect(root.setAttribute).toHaveBeenCalledWith("sync.secrets", 1);
        expect(root.setAttribute).toHaveBeenCalledWith(
          "sync.requested_secrets",
          1,
        );
        expect(root.setAttribute).toHaveBeenCalledWith("sync.skipped_secrets", 0);
        expect(root.setAttribute).toHaveBeenCalledWith(
          "sync.succeeded_secrets",
          1,
        );
        expect(root.setAttribute).toHaveBeenCalledWith("sync.errors", 0);
        expect(root.setAttribute).toHaveBeenCalledWith(
          "sync.namespace_list_succeeded",
          true,
        );
        expect(root.end).toHaveBeenCalled();

        const fetchSpan = spans.find(
          (entry) => entry.name === "source-fetch",
        )!.span;
        expect(fetchSpan.setAttribute).toHaveBeenCalledWith(
          "secret.provider",
          "alibaba-kms",
        );
        expect(fetchSpan.setAttribute).toHaveBeenCalledWith(
          "secret.name",
          "secret-a",
        );
        expect(fetchSpan.setAttribute).toHaveBeenCalledWith(
          "source.fetch.success",
          true,
        );
        expect(fetchSpan.end).toHaveBeenCalled();
      } finally {
        OTelSetTracer(undefined as never);
      }
    });

    it("records handled fetch failures on the fetch span", async () => {
      interface FakeSpan {
        setAttribute: jest.Mock;
        recordException: jest.Mock;
        setStatus: jest.Mock;
        end: jest.Mock;
      }
      const spans: Array<{ name: string; span: FakeSpan }> = [];
      const tracer = {
        startSpan: jest.fn((name: string) => {
          const span: FakeSpan = {
            setAttribute: jest.fn(),
            recordException: jest.fn(),
            setStatus: jest.fn(),
            end: jest.fn(),
          };
          spans.push({ name, span });
          return span;
        }),
        shutdown: jest.fn(async () => undefined),
      };
      OTelSetTracer(tracer as never);

      try {
        mockGetNamespaceSyncRequests.mockResolvedValue([
          {
            namespace: "default",
            annotations: [
              { provider: "alibaba-kms", secretNames: ["secret-a"] },
            ],
          },
        ]);
        mockSourceA.fetchSecret.mockRejectedValue(new Error("fetch failed"));

        const sync = new SecretSync(
          mockK8sClient as unknown as KubernetesClient,
          [mockSourceA],
          createMockConfig() as Config,
        );
        await sync.runSync();

        const fetchSpan = spans.find(
          (entry) => entry.name === "source-fetch",
        )!.span;
        expect(fetchSpan.setAttribute).toHaveBeenCalledWith(
          "source.fetch.success",
          false,
        );
        expect(fetchSpan.recordException).toHaveBeenCalledWith(
          expect.objectContaining({ message: "fetch failed" }),
        );
        expect(fetchSpan.end).toHaveBeenCalled();
      } finally {
        OTelSetTracer(undefined as never);
      }
    });
  });
});
