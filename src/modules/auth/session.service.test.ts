import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/client", () => ({ db: { transaction: vi.fn() } }));

import * as dbClientModule from "../../db/client";
import { REFRESH_TOKEN_REUSE_GRACE_MS } from "./auth.constants";
import { revokeRefreshToken, rotateRefreshToken } from "./session.service";

const db = vi.mocked(dbClientModule.db);

const userRow = { id: "user-1", email: "user@example.com", name: "User", role: "user", plan: "free" };

function tokenRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "token-1",
    userId: "user-1",
    tokenHash: "hash",
    familyId: "family-1",
    replacedByTokenId: null,
    portal: "user",
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    createdAt: new Date(),
    ...overrides,
  };
}

function mockTransaction(selects: unknown[][]) {
  const committed: Record<string, unknown>[] = [];
  const inserted: Record<string, unknown>[] = [];

  db.transaction.mockImplementation((async (callback: (tx: unknown) => Promise<unknown>) => {
    const pendingUpdates: Record<string, unknown>[] = [];
    const pendingInserts: Record<string, unknown>[] = [];
    const queue = [...selects];
    const tx = {
      select: () => {
        const rows = queue.shift() ?? [];
        const chain = {
          from: () => chain,
          where: () => chain,
          for: () => chain,
          limit: async () => rows,
        };
        return chain;
      },
      update: () => ({
        set: (values: Record<string, unknown>) => ({
          where: async () => {
            pendingUpdates.push(values);
          },
        }),
      }),
      insert: () => ({
        values: (values: Record<string, unknown>) => ({
          returning: async () => {
            pendingInserts.push(values);
            return [{ id: "token-next", ...values }];
          },
        }),
      }),
    };
    const result = await callback(tx);
    committed.push(...pendingUpdates);
    inserted.push(...pendingInserts);
    return result;
  }) as never);

  return { committed, inserted };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("rotateRefreshToken", () => {
  it("replaces an active token", async () => {
    const writes = mockTransaction([[tokenRow()], [userRow]]);

    const session = await rotateRefreshToken("raw", "user");

    expect(session.refreshToken).toBeTruthy();
    expect(writes.inserted).toHaveLength(1);
    expect(writes.committed).toEqual([
      { revokedAt: expect.any(Date), replacedByTokenId: "token-next" },
    ]);
  });

  it("accepts a just-replaced token without extending its grace period", async () => {
    const replaced = tokenRow({ revokedAt: new Date(Date.now() - 1_000), replacedByTokenId: "token-2" });
    const writes = mockTransaction([[replaced], [{ id: "token-2" }], [userRow]]);

    const session = await rotateRefreshToken("raw", "user");

    expect(session.refreshToken).toBeTruthy();
    expect(writes.inserted).toEqual([expect.objectContaining({ familyId: "family-1" })]);
    expect(writes.committed).toEqual([]);
  });

  it("commits the family revoke when a token is reused after the grace period", async () => {
    const replaced = tokenRow({
      revokedAt: new Date(Date.now() - REFRESH_TOKEN_REUSE_GRACE_MS - 1_000),
      replacedByTokenId: "token-2",
    });
    const writes = mockTransaction([[replaced]]);

    await expect(rotateRefreshToken("raw", "user")).rejects.toThrow("Refresh token reuse detected");
    expect(writes.committed).toEqual([{ revokedAt: expect.any(Date) }]);
    expect(writes.inserted).toEqual([]);
  });

  it("rejects a just-replaced token once its login has ended", async () => {
    const replaced = tokenRow({ revokedAt: new Date(), replacedByTokenId: "token-2" });
    const writes = mockTransaction([[replaced], []]);

    await expect(rotateRefreshToken("raw", "user")).rejects.toThrow("Refresh token reuse detected");
    expect(writes.inserted).toEqual([]);
  });

  it("rejects a token that was signed out rather than replaced", async () => {
    const writes = mockTransaction([[tokenRow({ revokedAt: new Date() })]]);

    await expect(rotateRefreshToken("raw", "user")).rejects.toThrow("Refresh token reuse detected");
    expect(writes.inserted).toEqual([]);
  });

  it("rejects a token from the other portal without touching its family", async () => {
    const writes = mockTransaction([[tokenRow({ portal: "admin" })]]);

    await expect(rotateRefreshToken("raw", "user")).rejects.toThrow("Invalid refresh token");
    expect(writes.committed).toEqual([]);
  });
});

describe("revokeRefreshToken", () => {
  it("ends the whole login", async () => {
    const writes = mockTransaction([[{ familyId: "family-1" }]]);

    await revokeRefreshToken("raw", "user");

    expect(writes.committed).toEqual([{ revokedAt: expect.any(Date) }]);
  });

  it("does nothing for an unknown token", async () => {
    const writes = mockTransaction([[]]);

    await revokeRefreshToken("raw", "user");

    expect(writes.committed).toEqual([]);
  });
});
