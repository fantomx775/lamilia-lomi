import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: { eq: vi.fn(), not: vi.fn(), is: vi.fn(), maybeSingle: vi.fn() },
  read: vi.fn(),
  rpc: vi.fn(),
  storage: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/media-r2", () => ({ readPrivateR2Avatar: mocks.read }));
vi.mock("@/lib/supabase/admin", () => ({
  createServiceRoleClient: () => ({
    from: () => ({ select: () => mocks.query }),
    rpc: mocks.rpc,
    storage: { from: mocks.storage },
  }),
}));

import { readCommunityAvatar } from "./avatar-repository";

const id = "e9c41d6a-bff0-418b-9625-eb8f46e7ba8a";
const approved = { data: { user_id: "owner", storage_provider: "r2" }, error: null };

beforeEach(() => {
  vi.resetAllMocks();
  mocks.query.eq.mockReturnValue(mocks.query);
  mocks.query.not.mockReturnValue(mocks.query);
  mocks.query.is.mockReturnValue(mocks.query);
  mocks.query.maybeSingle.mockResolvedValue(approved);
  mocks.read.mockResolvedValue(new Blob(["avatar"], { type: "image/webp" }));
  mocks.rpc.mockResolvedValue({ data: true, error: null });
});

describe("migrated private R2 avatars", () => {
  it("serves the approved image without revealing the storage URL", async () => {
    const response = await readCommunityAvatar(id, "public");
    expect(mocks.query.eq).toHaveBeenCalledWith("status", "approved");
    expect(mocks.read).toHaveBeenCalledWith(id);
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(response?.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response?.headers.has("Location")).toBe(false);
    expect(await response?.text()).toBe("avatar");
  });

  it("does not fetch an object when the profile or avatar fails the initial lookup", async () => {
    mocks.query.maybeSingle.mockResolvedValueOnce({ data: null, error: null });
    await expect(readCommunityAvatar(id, "public")).resolves.toBeNull();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("does not serve an avatar revoked during the R2 read", async () => {
    mocks.query.maybeSingle.mockResolvedValueOnce(approved).mockResolvedValueOnce({ data: null, error: null });
    await expect(readCommunityAvatar(id, "public")).resolves.toBeNull();
  });
});
