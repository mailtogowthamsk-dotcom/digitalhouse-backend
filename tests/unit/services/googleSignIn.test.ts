import { beforeEach, describe, expect, it, vi } from "vitest";
import { authenticateWithGoogle, linkGoogleAfterOtp, verifyGoogleIdToken } from "../../../src/services/googleAuth.service";
import type { User } from "../../../src/models/User.model";

const mocks = vi.hoisted(() => ({
  findOne: vi.fn(),
  findByPk: vi.fn(),
  create: vi.fn(),
  issueToken: vi.fn(),
  verifyIdToken: vi.fn()
}));

vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    verifyIdToken = mocks.verifyIdToken;
  }
}));
vi.mock("../../../src/models", () => ({
  User: { findOne: mocks.findOne, findByPk: mocks.findByPk, create: mocks.create }
}));
vi.mock("../../../src/config/db", () => ({
  sequelize: { transaction: (run: (tx: unknown) => unknown) => run({ LOCK: { UPDATE: "UPDATE" } }) }
}));
vi.mock("../../../src/utils/jwt.util", () => ({ signAccessToken: mocks.issueToken }));
vi.mock("../../../src/services/user.service", () => ({
  toAuthUser: (user: { id: number }) => ({ id: user.id })
}));
vi.mock("../../../src/services/authAnalytics.service", () => ({ trackAuthEvent: vi.fn() }));
vi.mock("../../../src/services/RegistrationStatus.service", () => ({
  registrationStatusService: { assertCanIssueSession: vi.fn() }
}));
vi.mock("../../../src/utils/r2Client", () => ({ toStorageKeyIfR2: vi.fn() }));

describe("Google sign-in", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("GOOGLE_CLIENT_ID", "test-client-id");
    mocks.verifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: "google-id", email: "Test@gmail.com", email_verified: true })
    });
    mocks.issueToken.mockReturnValue("test-session");
  });

  it("returns a registration redirect without creating an account or issuing a session", async () => {
    mocks.findOne.mockResolvedValue(null);

    await expect(authenticateWithGoogle("google-token")).resolves.toEqual({
      registrationRequired: true,
      email: "test@gmail.com"
    });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.issueToken).not.toHaveBeenCalled();
  });

  it("preserves sign-in for an existing Google subject", async () => {
    const user = { id: 4, googleId: "google-id", email: "test@gmail.com",
      profileComplete: true, status: "APPROVED", update: vi.fn() };
    mocks.findOne.mockResolvedValueOnce(user);

    await expect(authenticateWithGoogle("google-token")).resolves.toMatchObject({
      accessToken: "test-session",
      user: { id: 4 },
      linkedExistingAccount: false,
      needsProfileCompletion: false
    });
    expect(mocks.findOne).toHaveBeenCalledExactlyOnceWith({ where: { googleId: "google-id" } });
    expect(mocks.issueToken).toHaveBeenCalledWith({ userId: 4 });
  });

  it("does not sign in to a different app email through a saved Google subject", async () => {
    const user = { id: 4, googleId: "google-id", email: "other@gmail.com", status: "APPROVED", update: vi.fn() };
    mocks.findOne.mockResolvedValueOnce(user);
    await expect(authenticateWithGoogle("google-token")).rejects.toMatchObject({
      status: 409, conflictReason: "linked_email_mismatch"
    });
    expect(user.update).not.toHaveBeenCalled();
    expect(mocks.issueToken).not.toHaveBeenCalled();
  });

  it("signs in to the same approved account when Google can verify ownership of its email", async () => {
    const user = { id: 4, email: "test@gmail.com", status: "APPROVED", profileComplete: true, update: vi.fn() };
    mocks.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(user).mockResolvedValueOnce(null);
    mocks.findByPk.mockResolvedValue(user);
    await expect(authenticateWithGoogle("google-token")).resolves.toMatchObject({
      accessToken: "test-session", user: { id: 4 }, linkedExistingAccount: true, needsProfileCompletion: false
    });
    expect(user.update).toHaveBeenCalledWith(expect.objectContaining({ googleId: "google-id" }), expect.anything());
    expect(mocks.issueToken).toHaveBeenCalledWith({ userId: 4 });
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("requires email OTP when Google cannot authoritatively verify ownership", async () => {
    mocks.verifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: "google-id", email: "test@example.com", email_verified: true })
    });
    const user = { id: 4, status: "APPROVED", update: vi.fn() };
    mocks.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(user);
    await expect(authenticateWithGoogle("google-token")).rejects.toMatchObject({
      code: "GOOGLE_ACCOUNT_CONFLICT",
      conflictReason: "email_otp_required",
      email: "test@example.com"
    });
    expect(user.update).not.toHaveBeenCalled();
    expect(mocks.issueToken).not.toHaveBeenCalled();
  });

  it.each(["PENDING", "PENDING_REVIEW"])("opens registration status for an unlinked %s account", async (status) => {
    const user = { id: 4, email: "test@gmail.com", status, googleId: null, profileComplete: true, update: vi.fn() };
    mocks.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce(user);
    await expect(authenticateWithGoogle("google-token")).resolves.toMatchObject({
      accessToken: "test-session", user: { id: 4 }, needsProfileCompletion: false
    });
    expect(mocks.issueToken).toHaveBeenCalledWith({ userId: 4, purpose: "registration" });
    expect(user.update).not.toHaveBeenCalled();
  });

  it.each([
    [{ status: "SUSPENDED", googleId: null }, "account_not_approved"],
    [{ status: "APPROVED", googleId: "a-different-subject" }, "different_google_subject"]
  ])("does not link ineligible existing accounts", async (account, conflictReason) => {
    mocks.findOne.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 4, ...account });
    await expect(authenticateWithGoogle("google-token")).rejects.toMatchObject({
      code: "GOOGLE_ACCOUNT_CONFLICT", conflictReason, email: undefined
    });
    expect(mocks.findByPk).not.toHaveBeenCalled();
    expect(mocks.issueToken).not.toHaveBeenCalled();
  });

  it("links the verified Google subject to the same approved account after OTP", async () => {
    const user = { id: 4, email: "test@gmail.com", status: "APPROVED", update: vi.fn() };
    mocks.findByPk.mockResolvedValue(user);
    mocks.findOne.mockResolvedValue(null);
    await expect(linkGoogleAfterOtp(user as unknown as User, "google-token")).resolves.toBe(true);
    expect(user.update).toHaveBeenCalledWith(expect.objectContaining({ googleId: "google-id",
      linkedProviders: expect.arrayContaining(["GOOGLE"]) }), expect.objectContaining({ transaction: expect.anything() }));
  });

  it("rejects a mismatched email or Google subject already assigned elsewhere", async () => {
    const user = { id: 4, email: "test@gmail.com", status: "APPROVED", update: vi.fn() };
    await expect(linkGoogleAfterOtp({ ...user, email: "other@gmail.com" } as unknown as User, "google-token")).resolves.toBe(false);
    mocks.findByPk.mockResolvedValue(user);
    mocks.findOne.mockResolvedValue({ id: 5 });
    await expect(linkGoogleAfterOtp(user as unknown as User, "google-token")).resolves.toBe(false);
    expect(user.update).not.toHaveBeenCalled();
  });

  it.each([
    ["test@gmail.com", undefined, true, true],
    ["test@example.com", "example.com", true, true],
    ["test@example.com", undefined, true, false],
    ["test@example.com", "example.com", false, false]
  ])("uses Google email ownership rules for %s", async (email, hd, emailVerified, authoritative) => {
    mocks.verifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: "google-id", email, hd, email_verified: emailVerified })
    });
    await expect(verifyGoogleIdToken("google-token", { allowUnverifiedEmail: true }))
      .resolves.toMatchObject({ authoritativeEmail: authoritative });
  });

  it("allows an existing incomplete Google account to authenticate for registration recovery", async () => {
    mocks.findOne.mockResolvedValue({
      id: 5,
      email: "test@gmail.com",
      status: "PENDING",
      profileComplete: false,
      update: vi.fn()
    });

    await expect(authenticateWithGoogle("google-token")).resolves.toMatchObject({
      accessToken: "test-session",
      user: { id: 5 },
      needsProfileCompletion: true
    });
    expect(mocks.issueToken).toHaveBeenCalledWith({
      userId: 5, purpose: "google_registration", googleSub: "google-id"
    });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
