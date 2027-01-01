import { Config } from "../Config";
import { ResticSource } from "./ResticSource";

// We need to access private methods for testing
interface ResticSourceTest {
  normalizePath(value: string | undefined): string;
  parseExtraOptions(value: string | undefined): string[];
  runRestic(args: string[]): Promise<string>;
}

jest.mock("child_process", () => {
  const makeEmitter = (): Record<string, any> => {
    const ee: Record<string, any> = {
      _handlers: {} as Record<string, ((...args: unknown[]) => void)[]>,
    };
    ee.on = jest.fn((event: string, handler: (...args: unknown[]) => void) => {
      (ee._handlers[event] = ee._handlers[event] ?? []).push(handler);
      return ee;
    });
    ee.emit = (event: string, ...args: unknown[]) => {
      for (const handler of ee._handlers[event] ?? []) {
        handler(...args);
      }
    };
    return ee;
  };

  return {
    spawn: jest.fn(() => {
      const child = makeEmitter();
      child.stdout = makeEmitter();
      child.stderr = makeEmitter();
      child.pid = 12345;
      child.kill = jest.fn();
      return child;
    }),
  };
});

const { spawn } = jest.requireMock("child_process") as { spawn: jest.Mock };

function spawnedChild(index?: number): Record<string, any> {
  const results = spawn.mock.results;
  const result = index === undefined ? results[results.length - 1] : results[index];
  if (!result) {
    throw new Error(`No spawn call at index ${index}`);
  }
  return result.value;
}

function completeSnapshotResolution(
  snapshots: unknown,
  childIndex?: number,
): void {
  const child = spawnedChild(childIndex);
  child.stdout.emit("data", Buffer.from(JSON.stringify(snapshots)));
  child.emit("close", 0);
}

function completeDump(value: unknown, childIndex?: number): void {
  const child = spawnedChild(childIndex);
  child.stdout.emit("data", Buffer.from(JSON.stringify(value)));
  child.emit("close", 0);
}

describe("ResticSource", () => {
  let config: Config;
  let source: ResticSource;
  let killSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    config = new Config();
    config.RESTIC_REPOSITORY = "s3:https://example.com/restic-repo";
    config.RESTIC_PASSWORD = "restic-pass";
    config.RESTIC_PATH = "secrets/";
    config.RESTIC_OPTIONS = "";
    config.RESTIC_HOST = "";
    config.RESTIC_TAG = "";
    config.RESTIC_SNAPSHOT_PATH = "";
    config.RESTIC_MAX_SNAPSHOT_AGE_SECONDS = 0;
    config.RESTIC_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
    config.RESTIC_TIMEOUT_SECONDS = 120;
    config.RESTIC_RETRIES = 0;
    // Never signal a real process group from the mocked child pid (12345).
    killSpy = jest.spyOn(process, "kill").mockReturnValue(true);
    source = new ResticSource(config);
  });

  afterEach(() => {
    killSpy.mockRestore();
    jest.useRealTimers();
  });

  describe("isAvailable", () => {
    it("should return true when RESTIC_REPOSITORY and RESTIC_PASSWORD are set", () => {
      expect(source.isAvailable()).toBe(true);
    });

    it("should return false when RESTIC_REPOSITORY is empty", () => {
      config.RESTIC_REPOSITORY = "";
      const s = new ResticSource(config);
      expect(s.isAvailable()).toBe(false);
    });

    it("should return false when RESTIC_PASSWORD is empty", () => {
      config.RESTIC_PASSWORD = "";
      const s = new ResticSource(config);
      expect(s.isAvailable()).toBe(false);
    });

    it("should return false when both are empty", () => {
      config.RESTIC_REPOSITORY = "";
      config.RESTIC_PASSWORD = "";
      const s = new ResticSource(config);
      expect(s.isAvailable()).toBe(false);
    });
  });

  describe("normalizePath", () => {
    it("should strip leading slashes", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath(
        "/secrets/data",
      );
      expect(result).toBe("secrets/data");
    });

    it("should strip trailing slashes", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath(
        "secrets/data/",
      );
      expect(result).toBe("secrets/data");
    });

    it("should strip both leading and trailing slashes", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath(
        "/secrets/data/",
      );
      expect(result).toBe("secrets/data");
    });

    it("should collapse repeated slashes", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath(
        "//secrets//data//",
      );
      expect(result).toBe("secrets/data");
    });

    it("should return empty string for undefined", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath(
        undefined,
      );
      expect(result).toBe("");
    });

    it("should return empty string for empty string", () => {
      const result = (source as unknown as ResticSourceTest).normalizePath("");
      expect(result).toBe("");
    });
  });

  describe("parseExtraOptions", () => {
    it("should return empty array for undefined", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        undefined,
      );
      expect(result).toEqual([]);
    });

    it("should return empty array for empty string", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        "",
      );
      expect(result).toEqual([]);
    });

    it("should split unquoted options by whitespace", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        "--option1 value1 --option2 value2",
      );
      expect(result).toEqual(["--option1", "value1", "--option2", "value2"]);
    });

    it("should handle double-quoted options", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        '--option "value with spaces"',
      );
      expect(result).toEqual(["--option", "value with spaces"]);
    });

    it("should handle single-quoted options", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        "--option 'value with spaces'",
      );
      expect(result).toEqual(["--option", "value with spaces"]);
    });

    it("should handle mixed options", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        "--option1 val1 --option2 \"quoted val\" --option3 'also quoted'",
      );
      expect(result).toEqual([
        "--option1",
        "val1",
        "--option2",
        "quoted val",
        "--option3",
        "also quoted",
      ]);
    });

    it("should handle multiple quotes of the same type", () => {
      const result = (source as unknown as ResticSourceTest).parseExtraOptions(
        '-o "first value" -p "second value"',
      );
      expect(result).toEqual(["-o", "first value", "-p", "second value"]);
    });
  });

  describe("providerName", () => {
    it("should be 'restic'", () => {
      expect(source.providerName).toBe("restic");
    });
  });

  describe("init", () => {
    it("runs restic version and resolves on success", async () => {
      const init = source.init();
      const child = spawnedChild();
      expect(spawn).toHaveBeenCalledWith("restic", ["version"], expect.anything());
      child.emit("close", 0);

      await expect(init).resolves.toBeUndefined();
    });

    it("fails soft when restic version exits non-zero", async () => {
      const init = source.init();
      const child = spawnedChild();
      child.stderr.emit("data", Buffer.from("restic not usable"));
      child.emit("close", 1);

      await expect(init).resolves.toBeUndefined();
    });

    it("does not spawn when the source is not configured", async () => {
      config.RESTIC_REPOSITORY = "";

      await source.init();

      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe("beginCycle", () => {
    it("resolves the newest snapshot and dumps secrets from it", async () => {
      const cycle = source.beginCycle(["name-a", "name-b"]);
      completeSnapshotResolution([
        { id: "aaaaaaaa", short_id: "old00000", time: "2026-10-01T00:00:00Z" },
        { id: "bbbbbbbb", short_id: "new00000", time: "2026-10-22T06:00:00Z" },
        { id: "cccccccc", short_id: "mid00000", time: "2026-10-10T00:00:00Z" },
      ]);
      await cycle;

      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn.mock.calls[0][1]).toEqual(["snapshots", "--json"]);

      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toEqual({
        provider: "restic",
        secretName: "name-a",
        data: { key: "value" },
      });
      expect(spawn.mock.calls[1][1]).toEqual([
        "dump",
        "bbbbbbbb",
        "/secrets/name-a.json",
      ]);
    });

    it("breaks time ties by snapshot id", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "aaaaaaaa", time: "2026-10-22T06:00:00Z" },
        { id: "ffffffff", time: "2026-10-22T06:00:00Z" },
      ]);
      await cycle;

      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await fetch;
      expect(spawn.mock.calls[1][1]).toEqual([
        "dump",
        "ffffffff",
        "/secrets/name-a.json",
      ]);
    });

    it("records a cycle error and fails fetches without spawning", async () => {
      const cycle = source.beginCycle(["name-a"]);
      const child = spawnedChild();
      child.stderr.emit("data", Buffer.from("repository unavailable"));
      child.emit("close", 1);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "restic snapshots exited with code 1: repository unavailable",
      );
      // Only the failing snapshots call spawned.
      expect(spawn).toHaveBeenCalledTimes(1);

      source.endCycle();
      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("fails fetches when the repository has no snapshots", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([]);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "restic snapshots returned no snapshots",
      );
    });

    it("records a cycle error for invalid snapshot JSON", async () => {
      const cycle = source.beginCycle(["name-a"]);
      const child = spawnedChild();
      child.stdout.emit("data", Buffer.from("not json"));
      child.emit("close", 0);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "restic snapshots returned invalid JSON",
      );
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("fails fetches when no snapshot has a usable id", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        null,
        { time: "2026-01-01T00:00:00Z" },
        { id: "" },
      ]);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "restic snapshots returned no usable snapshot id",
      );
    });

    it.each([
      ["aaaaaaaa", "short id"],
      ["a".repeat(64), "full id"],
    ])("accepts a valid %s snapshot id (%s) and dumps with it", async (id) => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([{ id, time: "2026-10-22T06:00:00Z" }]);
      await cycle;

      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await fetch;

      expect(spawn.mock.calls[1][1]).toEqual([
        "dump",
        id,
        "/secrets/name-a.json",
      ]);
    });

    it.each([
      "1234567",
      "a".repeat(65),
      "ABCDEF12",
      "zzzzzzzz",
      "-abcdef12",
      "aaaa aaaa",
      "aaaaaaaa\n",
    ])(
      "ignores invalid snapshot id %p in favour of an older valid one",
      async (invalidId) => {
        const cycle = source.beginCycle(["name-a"]);
        completeSnapshotResolution([
          { id: "bbbbbbbb", time: "2026-10-01T00:00:00Z" },
          { id: invalidId, time: "2026-10-22T06:00:00Z" },
        ]);
        await cycle;

        const fetch = source.fetchSecret("name-a");
        completeDump({ key: "value" });
        await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
        expect(spawn.mock.calls[1][1]).toEqual([
          "dump",
          "bbbbbbbb",
          "/secrets/name-a.json",
        ]);
      },
    );

    it("fails with a clear error when no snapshot id has a valid shape", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "-abcdef12", time: "2026-10-22T06:00:00Z" },
        { id: "NEWEST123", time: "2026-10-22T07:00:00Z" },
      ]);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "restic snapshots returned no usable snapshot id (expected 8-64 lowercase hex characters)",
      );
      // Only the snapshots call spawned; no dump for an unusable snapshot.
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("dumps with the repository/password captured by beginCycle after a mid-cycle change", async () => {
      const snap = config.snapshot();
      const cycle = source.beginCycle(["db"], { config: snap });
      completeSnapshotResolution([
        { id: "a1b2c3d4", time: "2026-10-22T06:00:00Z" },
      ]);
      await cycle;

      // A reload mutates the live config after the snapshot was resolved.
      config.RESTIC_REPOSITORY = "s3:https://other.example.com/repo";
      config.RESTIC_PASSWORD = "changed-pass";

      const fetch = source.fetchSecret("db", { config: snap });
      completeDump({ key: "value" });
      await fetch;

      const dumpOptions = spawn.mock.calls[1][2] as {
        env: NodeJS.ProcessEnv;
      };
      expect(dumpOptions.env.RESTIC_REPOSITORY).toBe(
        "s3:https://example.com/restic-repo",
      );
      expect(dumpOptions.env.RESTIC_PASSWORD).toBe("restic-pass");
    });
  });

  describe("snapshot filters", () => {
    it("passes host, tag and path filters to restic snapshots", async () => {
      config.RESTIC_HOST = " backup-host ";
      config.RESTIC_TAG = "daily";
      config.RESTIC_SNAPSHOT_PATH = "/srv/secrets";

      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "a1b2c3d4", time: "2026-10-22T06:00:00Z" },
      ]);
      await cycle;

      expect(spawn.mock.calls[0][1]).toEqual([
        "snapshots",
        "--json",
        "--host=backup-host",
        "--tag=daily",
        "--path=/srv/secrets",
      ]);
    });

    it("omits empty filters", async () => {
      config.RESTIC_HOST = "   ";
      config.RESTIC_TAG = "";
      config.RESTIC_SNAPSHOT_PATH = "";

      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "a1b2c3d4", time: "2026-10-22T06:00:00Z" },
      ]);
      await cycle;

      expect(spawn.mock.calls[0][1]).toEqual(["snapshots", "--json"]);
    });
  });

  describe("snapshot freshness", () => {
    beforeEach(() => {
      config.RESTIC_MAX_SNAPSHOT_AGE_SECONDS = 172800;
    });

    it("fails the cycle when the newest snapshot is too old", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "5a1e5a1e", time: "2026-10-01T00:00:00Z" },
      ]);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        /is \d+s old, above RESTIC_MAX_SNAPSHOT_AGE_SECONDS=172800; refusing to apply stale secrets/,
      );
      // No dump is spawned for a stale snapshot.
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("accepts a snapshot within the configured maximum age", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "f4e5f4e5", time: new Date(Date.now() - 60_000).toISOString() },
      ]);
      await cycle;

      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("treats a maximum age of 0 as disabled", async () => {
      config.RESTIC_MAX_SNAPSHOT_AGE_SECONDS = 0;
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "aaaaaaaa", time: "2020-01-01T00:00:00Z" },
      ]);
      await cycle;

      const fetch = source.fetchSecret("name-a");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("accepts an old snapshot with the default configuration", async () => {
      // Snapshots are produced when secrets are pushed, not on a schedule:
      // the shipped default must not reject the newest snapshot by age.
      const defaultConfig = new Config();
      defaultConfig.RESTIC_REPOSITORY = "s3:https://example.com/restic-repo";
      defaultConfig.RESTIC_PASSWORD = "restic-pass";
      defaultConfig.RESTIC_PATH = "secrets";
      const defaultSource = new ResticSource(defaultConfig);

      const cycle = defaultSource.beginCycle(["name-a"]);
      completeSnapshotResolution([
        { id: "aaaaaaaa", time: "2020-01-01T00:00:00Z" },
      ]);
      await cycle;

      const fetch = defaultSource.fetchSecret("name-a");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("fails when the snapshot time is unparseable and the guard is enabled", async () => {
      const cycle = source.beginCycle(["name-a"]);
      completeSnapshotResolution([{ id: "0a0b0c0d" }]);
      await cycle;

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        /no parseable time/,
      );
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  describe("fetchSecret", () => {
    it("rejects an invalid snapshot id before spawning restic", async () => {
      (source as unknown as { snapshotId?: string }).snapshotId = "-abcdef12";

      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        'Invalid restic snapshot id "-abcdef12": expected 8-64 lowercase hex characters',
      );
      expect(spawn).not.toHaveBeenCalled();
    });

    it("uses restic dump and never restores the snapshot", async () => {
      const fetch = source.fetchSecret("feedwatcher");
      completeDump({ LLM_MODEL: "gpt-4" });
      await fetch;

      const args = spawn.mock.calls[0][1];
      expect(args[0]).toBe("dump");
      expect(args[1]).toBe("latest");
      expect(args[2]).toBe("/secrets/feedwatcher.json");
      expect(args).not.toContain("restore");
      expect(args).not.toContain("--include");
      expect(args).not.toContain("--target");
    });

    it("decodes a multi-byte UTF-8 character split across chunks", async () => {
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();
      const payload = Buffer.from(JSON.stringify({ k: "é" }));
      const splitAt = payload.indexOf(Buffer.from("é")) + 1;
      child.stdout.emit("data", payload.subarray(0, splitAt));
      child.stdout.emit("data", payload.subarray(splitAt));
      child.emit("close", 0);

      const result = await fetch;
      expect(result).toEqual({
        provider: "restic",
        secretName: "name-a",
        data: { k: "é" },
      });
      expect(JSON.stringify(result.data)).not.toContain("\uFFFD");
    });

    it("decodes multi-byte UTF-8 stderr split across chunks", async () => {
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();
      const message = Buffer.from("échec de connexion");
      child.stderr.emit("data", message.subarray(0, 1));
      child.stderr.emit("data", message.subarray(1));
      child.emit("close", 1);

      const error = (await fetch.catch((err) => err)) as Error;
      expect(error.message).toContain("échec de connexion");
      expect(error.message).not.toContain("\uFFFD");
    });

    it("fails on invalid JSON", async () => {
      const fetch = source.fetchSecret("bad-json");
      const child = spawnedChild();
      child.stdout.emit("data", Buffer.from("not json"));
      child.emit("close", 0);
      await expect(fetch).rejects.toThrow("is not valid JSON");
    });

    it("fails when the file does not contain a JSON object", async () => {
      const fetch = source.fetchSecret("array");
      completeDump(["a", "b"]);
      await expect(fetch).rejects.toThrow("must contain a JSON object");
    });

    it.each([42, null, "text"])(
      "rejects the JSON scalar %p",
      async (payload) => {
        const fetch = source.fetchSecret("scalar");
        completeDump(payload);
        await expect(fetch).rejects.toThrow("must contain a JSON object");
      },
    );

    it("rejects a nested object value", async () => {
      const fetch = source.fetchSecret("nested");
      completeDump({ a: { b: 1 } });
      await expect(fetch).rejects.toThrow("non-scalar");
    });

    it("stringifies numbers and booleans and skips null values", async () => {
      const fetch = source.fetchSecret("mixed");
      completeDump({ count: 3, enabled: true, missing: null });
      await expect(fetch).resolves.toEqual({
        provider: "restic",
        secretName: "mixed",
        data: { count: "3", enabled: "true" },
      });
    });

    it("accepts an empty object with zero data keys", async () => {
      const fetch = source.fetchSecret("empty");
      completeDump({});
      await expect(fetch).resolves.toEqual({
        provider: "restic",
        secretName: "empty",
        data: {},
      });
    });

    it("fails without spawning when the source is not configured", async () => {
      config.RESTIC_PASSWORD = "";
      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "Restic source not configured",
      );
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe("name and path validation", () => {
    it.each(["../x", "/abs", "a//b", "a*", "a?b", "a[b]", "a/./b", "a\\b"])(
      "rejects invalid restic secret name %p",
      async (name) => {
        await expect(source.fetchSecret(name)).rejects.toThrow(
          /Invalid restic secret name/,
        );
        expect(spawn).not.toHaveBeenCalled();
      },
    );

    it("accepts letters, digits, dots, underscores, dashes and slashes", async () => {
      const fetch = source.fetchSecret("secrets/a.b-c_d");
      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({
        secretName: "secrets/a.b-c_d",
      });
      expect(spawn.mock.calls[0][1][2]).toBe(
        "/secrets/secrets/a.b-c_d.json",
      );
    });

    it("rejects a RESTIC_PATH with traversal or glob characters", async () => {
      config.RESTIC_PATH = "../etc";
      await expect(source.fetchSecret("name-a")).rejects.toThrow(
        "Invalid RESTIC_PATH",
      );
      expect(spawn).not.toHaveBeenCalled();
    });

    it("rejects an empty secret name", async () => {
      await expect(source.fetchSecret("")).rejects.toThrow(
        "restic secret name must not be empty",
      );
    });
  });

  describe("timeout and retries", () => {
    it("kills the process group of a hung restic invocation with SIGKILL", async () => {
      jest.useFakeTimers();
      const fetch = source.fetchSecret("name-a");
      spawnedChild();

      jest.advanceTimersByTime(120_000);
      await expect(fetch).rejects.toThrow(
        "restic dump timed out after 120000ms",
      );
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
    });

    it("retries a transient failure and then succeeds", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const fetch = source.fetchSecret("name-a");

      const first = spawnedChild();
      first.stderr.emit("data", Buffer.from("temporary failure"));
      first.emit("close", 1);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1000);
      expect(spawn).toHaveBeenCalledTimes(2);

      completeDump({ key: "value" });
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("retries a timed-out invocation", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const fetch = source.fetchSecret("name-a");

      spawnedChild(0);
      await jest.advanceTimersByTimeAsync(120_000);
      await jest.advanceTimersByTimeAsync(1000);
      expect(spawn).toHaveBeenCalledTimes(2);

      completeDump({ key: "value" }, 1);
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it("retries a temporary spawn failure (EAGAIN)", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const fetch = source.fetchSecret("name-a");

      const first = spawnedChild(0);
      first.emit(
        "error",
        Object.assign(new Error("spawn restic EAGAIN"), { code: "EAGAIN" }),
      );
      await jest.advanceTimersByTimeAsync(1000);
      expect(spawn).toHaveBeenCalledTimes(2);

      completeDump({ key: "value" }, 1);
      await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
    });

    it.each([
      {
        label: "exit 11 (lock failure)",
        exitCode: 11,
        stderr: "repository is already locked",
        retried: true,
      },
      {
        label: "exit 1 connection reset",
        exitCode: 1,
        stderr: "read tcp: connection reset by peer",
        retried: true,
      },
      {
        label: "exit 1 temporary failure",
        exitCode: 1,
        stderr: "temporary failure",
        retried: true,
      },
      {
        label: "exit 1 timeout",
        exitCode: 1,
        stderr: "context deadline: timed out",
        retried: true,
      },
      {
        label: "exit 12 wrong password",
        exitCode: 12,
        stderr: "wrong password or no key found",
        retried: false,
      },
      {
        label: "exit 10 missing repository",
        exitCode: 10,
        stderr: "repository does not exist",
        retried: false,
      },
      {
        label: "exit 1 Access Denied",
        exitCode: 1,
        stderr: "Access Denied",
        retried: false,
      },
      {
        label: "exit 1 invalid argument",
        exitCode: 1,
        stderr: "invalid argument",
        retried: false,
      },
      {
        label: "exit 1 unknown error",
        exitCode: 1,
        stderr: "something unexpected happened",
        retried: false,
      },
      {
        label: "exit 2 usage error",
        exitCode: 2,
        stderr: "unknown flag: --nope",
        retried: false,
      },
      {
        label: "exit 3 backend error",
        exitCode: 3,
        stderr: "backend error",
        retried: false,
      },
    ])("$label -> retried=$retried", async ({ exitCode, stderr, retried }) => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const outcome = source.fetchSecret("name-a").then(
        () => ({ ok: true as const }),
        (error: Error) => ({ ok: false as const, error }),
      );

      const first = spawnedChild(0);
      first.stderr.emit("data", Buffer.from(stderr));
      first.emit("close", exitCode);

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1000);

      if (retried) {
        expect(spawn).toHaveBeenCalledTimes(2);
        completeDump({ key: "value" }, 1);
        await expect(outcome).resolves.toEqual({ ok: true });
      } else {
        expect(spawn).toHaveBeenCalledTimes(1);
        await expect(outcome).resolves.toMatchObject({
          ok: false,
          error: { message: expect.stringContaining("exited with code") },
        });
      }
    });

    it("does not retry when RESTIC_RETRIES is 0", async () => {
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();
      child.stderr.emit("data", Buffer.from("failed"));
      child.emit("close", 1);

      await expect(fetch).rejects.toThrow("restic dump exited with code 1");
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("does not retry a missing restic binary", async () => {
      config.RESTIC_RETRIES = 2;
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();
      const error = Object.assign(new Error("spawn restic ENOENT"), {
        code: "ENOENT",
      });
      child.emit("error", error);

      await expect(fetch).rejects.toThrow("spawn restic ENOENT");
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("kills the process group when the cycle is aborted", async () => {
      const controller = new AbortController();
      const fetch = source.fetchSecret("name-a", {
        signal: controller.signal,
      });
      spawnedChild();

      controller.abort(new Error("cycle deadline"));

      await expect(fetch).rejects.toThrow("cycle deadline");
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
    });

    it("aborts a retry backoff when the cycle deadline fires", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const controller = new AbortController();
      const outcome = source
        .fetchSecret("name-a", { signal: controller.signal })
        .then(
          () => ({ ok: true as const }),
          (error: Error) => ({ ok: false as const, error }),
        );

      const first = spawnedChild(0);
      first.stderr.emit("data", Buffer.from("temporary failure"));
      first.emit("close", 1);

      // Settle into the backoff without letting the delay elapse.
      await jest.advanceTimersByTimeAsync(0);
      expect(spawn).toHaveBeenCalledTimes(1);

      controller.abort(new Error("cycle deadline"));
      const result = await outcome;

      expect(result.ok).toBe(false);
      expect((result as { ok: false; error: Error }).error.message).toBe(
        "cycle deadline",
      );

      // The backoff timer was cleared: no second spawn even after the delay.
      await jest.advanceTimersByTimeAsync(5_000);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it("sleep unrefs its timer and rejects on abort", async () => {
      const unref = jest.fn();
      const setTimeoutSpy = jest
        .spyOn(global, "setTimeout")
        .mockImplementation(
          (() => ({ unref })) as unknown as typeof setTimeout,
        );
      try {
        const controller = new AbortController();
        const sleep = (
          source as unknown as {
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
  });

  describe("output limits", () => {
    it("rejects oversized stdout and kills the process group", async () => {
      config.RESTIC_MAX_OUTPUT_BYTES = 64;
      config.RESTIC_RETRIES = 2;
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();

      child.stdout.emit("data", Buffer.alloc(65, 0x61));

      await expect(fetch).rejects.toThrow(
        "restic dump output exceeded the RESTIC_MAX_OUTPUT_BYTES limit of 64 bytes (stdout)",
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
    });

    it("rejects oversized stderr and kills the process group", async () => {
      config.RESTIC_MAX_OUTPUT_BYTES = 64;
      config.RESTIC_RETRIES = 2;
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();

      child.stderr.emit("data", Buffer.alloc(65, 0x62));

      await expect(fetch).rejects.toThrow(
        "restic dump output exceeded the RESTIC_MAX_OUTPUT_BYTES limit of 64 bytes (stderr)",
      );
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(killSpy).toHaveBeenCalledWith(-12345, "SIGKILL");
    });

    it("ignores later chunks after the output limit was exceeded", async () => {
      config.RESTIC_MAX_OUTPUT_BYTES = 64;
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();

      child.stdout.emit("data", Buffer.alloc(65, 0x61));
      child.stdout.emit("data", Buffer.from("ignored"));
      child.emit("close", 0);

      await expect(fetch).rejects.toThrow("output exceeded");
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  describe("cycle benchmark", () => {
    it("performs one snapshot resolution and one dump per unique secret", async () => {
      const names = Array.from({ length: 47 }, (_, index) => `secret-${index}`);

      const cycle = source.beginCycle(names);
      completeSnapshotResolution([
        { id: "a1b2c3d4", time: "2026-10-22T06:00:00Z" },
      ]);
      await cycle;

      for (const name of names) {
        const fetch = source.fetchSecret(name);
        completeDump({ key: name });
        await fetch;
      }

      expect(spawn).toHaveBeenCalledTimes(48);
      const commands = spawn.mock.calls.map((call) => call[1][0]);
      expect(commands.filter((command) => command === "snapshots")).toHaveLength(
        1,
      );
      expect(commands.filter((command) => command === "dump")).toHaveLength(47);
      expect(commands).not.toContain("restore");
    });
  });

  describe("credential redaction", () => {
    beforeEach(() => {
      config.RESTIC_REPOSITORY =
        "s3:https://user:secret@example.com/restic-repo";
      config.RESTIC_PASSWORD = "restic-pass";
      config.RESTIC_OPTIONS = "--option secret-value";
      source = new ResticSource(config);
    });

    it("masks the repository in the initialization log", async () => {
      const logs: string[] = [];
      const logSpy = jest
        .spyOn(console, "log")
        .mockImplementation((...args: unknown[]) => {
          logs.push(args.map(String).join(" "));
        });

      const init = source.init();
      const child = spawnedChild();
      child.emit("close", 0);
      await init;

      expect(
        logs.some((line) =>
          line.includes("s3:https://***@example.com/restic-repo"),
        ),
      ).toBe(true);
      expect(logs.some((line) => line.includes("user:secret"))).toBe(false);
      logSpy.mockRestore();
    });

    it("sanitizes restic stderr in the thrown error", async () => {
      const fetch = source.fetchSecret("name-a");
      const child = spawnedChild();
      child.stderr.emit(
        "data",
        Buffer.from(
          "Fatal: unable to open s3:https://user:secret@example.com/restic-repo password restic-pass options --option secret-value",
        ),
      );
      child.emit("close", 1);

      const error = (await fetch.catch((err) => err)) as Error;
      expect(error.message).toContain("restic dump exited with code 1");
      expect(error.message).toContain("s3:https://***@example.com/restic-repo");
      expect(error.message).not.toContain("user:secret");
      expect(error.message).not.toContain("restic-pass");
      expect(error.message).not.toContain("secret-value");
    });

    function captureConsole() {
      const lines: string[] = [];
      const record = (...args: unknown[]) => {
        lines.push(args.map((arg) => String(arg)).join(" "));
      };
      const spies = [
        jest.spyOn(console, "log").mockImplementation(record),
        jest.spyOn(console, "warn").mockImplementation(record),
        jest.spyOn(console, "error").mockImplementation(record),
      ];
      return {
        lines,
        text: () => lines.join("\n"),
        restore: () => spies.forEach((spy) => spy.mockRestore()),
      };
    }

    it("sanitizes the retry warning", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const capture = captureConsole();

      try {
        const fetch = source.fetchSecret("name-a");
        const first = spawnedChild();
        first.stderr.emit(
          "data",
          Buffer.from(
            "temporary failure at s3:https://user:secret@example.com/restic-repo restic-pass",
          ),
        );
        first.emit("close", 1);

        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(1000);
        completeDump({ key: "value" });
        await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
      } finally {
        capture.restore();
      }

      expect(capture.text()).toContain("***");
      expect(capture.text()).not.toContain("user:secret");
      expect(capture.text()).not.toContain("restic-pass");
    });

    it("masks a sensitive option fragment echoed by restic", async () => {
      jest.useFakeTimers();
      config.RESTIC_RETRIES = 1;
      const capture = captureConsole();

      try {
        const fetch = source.fetchSecret("name-a");
        const first = spawnedChild();
        first.stderr.emit(
          "data",
          Buffer.from("temporary failure using --sftp.password=option-secret"),
        );
        first.emit("close", 1);

        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(1000);
        completeDump({ key: "value" });
        await expect(fetch).resolves.toMatchObject({ secretName: "name-a" });
      } finally {
        capture.restore();
      }

      expect(capture.text()).toContain("--sftp.password=***");
      expect(capture.text()).not.toContain("option-secret");
    });
  });
});
