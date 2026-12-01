import { sequelize } from "../config/db";
import { consumeRegistrationProof } from "./registrationEmail.service";
import { Op } from "sequelize";
import { User } from "../models";
import { AUTH_PROVIDERS, DEFAULT_APP_COMMUNITY } from "../constants/auth.constants";
import { ensureLinkedProviders, mergeLinkedProvider, resolveLoginSource } from "../utils/authProvider.util";
import { usernameService } from "./Username.service";
import { assertValidKulam } from "./kulamValidation.service";
import { ensureUserProfile } from "./ensureUserProfile";
import {
  toPublicUrlIfR2,
  toPrivateSignedUrlIfR2,
  toStorageKeyIfR2
} from "../utils/r2Client";

export type RegisterInput = {
  fullName: string;
  username: string;
  gender?: string | null;
  dob?: string | null;
  email: string;
  emailVerificationProof?: string;
  mobile: string;
  occupation?: string | null;
  fatherName: string;
  address: string;
  workStudyDetails?: string | null;
  location?: string | null;
  taluk: string;
  kulam?: string | null;
  profilePhoto?: string | null;
  govtIdType?: string | null;
  govtIdFile?: string | null;
  referralCode?: string | null;
};

export type VerifiedGoogleRegistration = { sub: string; email: string; authoritativeEmail: boolean };

async function findGoogleRegistration(identity: VerifiedGoogleRegistration): Promise<User | null> {
  const existing = await findByGoogleId(identity.sub);
  if (!existing) return null;
  if (
    existing.signupProvider === AUTH_PROVIDERS.GOOGLE &&
    existing.email === identity.email &&
    existing.profileComplete &&
    ["PENDING", "PENDING_REVIEW"].includes(existing.status)
  ) return existing;
  throw Object.assign(new Error("This Google account is already registered. Sign in with Google to continue."), {
    status: 409,
    code: "GOOGLE_ACCOUNT_EXISTS"
  });
}

/** One account per email; one per mobile if provided */
export async function register(
  data: RegisterInput,
  resumeUserId?: number,
  googleIdentity?: VerifiedGoogleRegistration
): Promise<User> {
  const email = data.email.toLowerCase().trim();
  if (googleIdentity && (resumeUserId !== undefined || email !== googleIdentity.email)) {
    throw Object.assign(new Error("Use the verified email from your selected Google account."), {
      status: 400,
      code: "GOOGLE_EMAIL_MISMATCH"
    });
  }
  if (googleIdentity) {
    const existing = await findGoogleRegistration(googleIdentity);
    if (existing) return existing;
  }
  if (data.govtIdFile?.trim()) {
    throw Object.assign(
      new Error(
        "Upload the identity document after registration using private identity storage"
      ),
      { status: 400 }
    );
  }

  const existingEmail = await findByEmail(email);
  if (resumeUserId !== undefined && existingEmail?.id !== resumeUserId) {
    throw Object.assign(new Error("Use the email from your signed-in Google account."), { status: 400 });
  }
  if (existingEmail && resumeUserId === undefined) {
    if (googleIdentity && existingEmail.googleId === googleIdentity.sub) {
      const existing = await findGoogleRegistration(googleIdentity);
      if (existing) return existing;
    }
    throw Object.assign(new Error("This email is already registered."), {
      status: 409,
      code: "EMAIL_ALREADY_REGISTERED"
    });
  }

  if (data.mobile && data.mobile.trim()) {
    const { assertValidMobile } = await import("../utils/mobile.util");
    const mobile = assertValidMobile(data.mobile);
    const existingMobile = await findByMobile(mobile);
    if (existingMobile && existingMobile.id !== resumeUserId) {
      throw Object.assign(new Error("This mobile number is already registered."), {
        status: 409,
        code: "MOBILE_ALREADY_REGISTERED"
      });
    }
    data = { ...data, mobile };
  }

  const username = usernameService.normalizeUsername(data.username);
  usernameService.validateUsernameFormat(username);
  if (!(await usernameService.isUsernameAvailable(username, resumeUserId))) {
    throw Object.assign(new Error("This username is already taken."), {
      status: 409,
      code: "USERNAME_TAKEN"
    });
  }

  const kulam = await assertValidKulam(data.kulam);
  const location = (data.location ?? "").trim();
  if (!location) {
    throw Object.assign(new Error("Please select your location."), { status: 400 });
  }
  const fatherName = data.fatherName?.trim() || "";
  const address = data.address?.trim() || "";
  if (!data.mobile?.trim()) {
    throw Object.assign(new Error("Please enter your mobile number."), { status: 400 });
  }
  if (!fatherName) {
    throw Object.assign(new Error("Please enter your father's name."), { status: 400 });
  }
  if (!address) {
    throw Object.assign(new Error("Please enter your address."), { status: 400 });
  }

  const referralCode = data.referralCode?.trim() || "";
  if (referralCode) {
    const { referralService } = await import("./Referral.service");
    await referralService.assertUsableReferralCode(referralCode, resumeUserId);
  }

  try {
    const registrationFields = {
      fullName: data.fullName.trim(),
      username,
      gender: data.gender?.trim() || null,
      dob: data.dob ? (data.dob as any) : null,
      email,
      mobile: data.mobile?.trim() || null,
      occupation: data.occupation?.trim() || null,
      location,
      district: location,
      community: DEFAULT_APP_COMMUNITY,
      kulam,
      profilePhoto: toStorageKeyIfR2(data.profilePhoto ?? null),
      govtIdType: data.govtIdType?.trim() || null,
      govtIdFile: null,
      profileComplete: true
    } as const;

    const user = await sequelize.transaction(async (transaction) => {
      let account: User;
      if (resumeUserId !== undefined && existingEmail) {
        const [updated] = await User.update({
          ...registrationFields,
          linkedProviders: mergeLinkedProvider(ensureLinkedProviders(existingEmail), AUTH_PROVIDERS.EXISTING_LOGIN)
        }, {
          where: {
            id: resumeUserId,
            email,
            signupProvider: AUTH_PROVIDERS.GOOGLE,
            profileComplete: false,
            status: { [Op.in]: ["PENDING", "PENDING_REVIEW"] }
          },
          transaction
        });
        if (!updated) {
          throw Object.assign(new Error("This registration cannot be resumed. Please sign in again."), {
            status: 409
          });
        }
        account = await existingEmail.reload({ transaction });
      } else {
        const needsProof = googleIdentity ? !googleIdentity.authoritativeEmail : Boolean(data.emailVerificationProof);
        if (needsProof) {
          await consumeRegistrationProof(email, data.emailVerificationProof, transaction);
        }
        const provider = googleIdentity ? AUTH_PROVIDERS.GOOGLE : AUTH_PROVIDERS.EXISTING_LOGIN;
        account = await User.create({
          ...registrationFields,
          status: "PENDING",
          emailVerified: Boolean(googleIdentity?.authoritativeEmail || needsProof),
          signupProvider: provider,
          linkedProviders: [provider],
          ...(googleIdentity ? { googleId: googleIdentity.sub, providerUserId: googleIdentity.sub } : {})
        } as any, { transaction });
      }

      const profile = await ensureUserProfile(account.id, transaction);
      const occupation = data.occupation?.trim() || null;
      const workStudyDetails = data.workStudyDetails?.trim() || null;
      const personal: Record<string, string> = { fatherName, address };
      if (occupation) personal.occupation = occupation;
      if (workStudyDetails) personal.workStudyDetails = workStudyDetails;
      await profile.update({
        community: { ...profile.community, kulam, nativeTaluk: data.taluk },
        personal
      }, { transaction });
      return account;
    });

    if (referralCode) {
      const { referralService } = await import("./Referral.service");
      await referralService.attachReferralCodeAtRegistration(user.id, referralCode);
    }

    void import("./registrationDesk/RegistrationNotify.service")
      .then((m) => m.enqueueRegistrationReceived(user.id))
      .catch((err) => {
        console.error(
          "[registration-notify] enqueue failed:",
          err instanceof Error ? err.message : err
        );
      });

    return user;
  } catch (e: any) {
    const isDup =
      e?.name === "SequelizeUniqueConstraintError" || e?.parent?.code === "ER_DUP_ENTRY";
    if (googleIdentity && (isDup || e?.code === "REGISTRATION_EMAIL_VERIFICATION_REQUIRED")) {
      const existing = await findGoogleRegistration(googleIdentity);
      if (existing) return existing;
    }
    if (isDup) {
      const fields = (e?.fields && typeof e.fields === "object" ? Object.keys(e.fields) : []) as string[];
      const sql = String(e?.parent?.sqlMessage ?? e?.message ?? "").toLowerCase();
      if (fields.includes("email") || sql.includes("email")) {
        throw Object.assign(new Error("This email is already registered."), {
          status: 409,
          code: "EMAIL_ALREADY_REGISTERED"
        });
      }
      if (fields.includes("mobile") || sql.includes("mobile")) {
        throw Object.assign(new Error("This mobile number is already registered."), {
          status: 409,
          code: "MOBILE_ALREADY_REGISTERED"
        });
      }
      if (fields.includes("username") || sql.includes("username")) {
        throw Object.assign(new Error("This username is already taken."), {
          status: 409,
          code: "USERNAME_TAKEN"
        });
      }
      throw Object.assign(
        new Error("This mobile number/email is already registered."),
        { status: 409, code: "ACCOUNT_ALREADY_EXISTS" }
      );
    }
    throw e;
  }
}


export async function findByEmail(email: string): Promise<User | null> {
  return User.findOne({ where: { email: email.toLowerCase().trim() } });
}

export async function findByGoogleId(googleId: string): Promise<User | null> {
  return User.findOne({ where: { googleId } });
}

export async function findById(id: number): Promise<User | null> {
  return User.findByPk(id);
}

/** Hide sensitive fields from API responses */
export function toSafeUser(user: User) {
  return toAuthUser(user);
}

/** Auth/session user payload for mobile */
export function toAuthUser(user: User) {
  const requested = Array.isArray(user.registrationRequestedFields)
    ? user.registrationRequestedFields.filter((f) => typeof f === "string")
    : [];
  return {
    id: user.id,
    fullName: user.fullName,
    username: user.username ?? null,
    email: user.email,
    mobile: user.mobile ?? null,
    status: user.status,
    createdAt: user.createdAt,
    // Google incomplete must stay false; do not coerce null→true for GOOGLE.
    profileComplete:
      user.signupProvider === AUTH_PROVIDERS.GOOGLE
        ? user.profileComplete === true
        : user.profileComplete !== false,
    needsUsernameSetup:
      !String(user.username ?? "").trim() &&
      (user.status === "APPROVED" || user.profileComplete === true),
    profileVisibility: user.profileVisibility ?? "PUBLIC",
    allowConnectionRequests: user.allowConnectionRequests !== false,
    signupProvider: user.signupProvider ?? AUTH_PROVIDERS.EXISTING_LOGIN,
    linkedProviders: ensureLinkedProviders(user),
    emailVerified: !!user.emailVerified,
    profilePhoto: toPublicUrlIfR2(user.profilePhoto ?? null),
    registrationAdminRemarks: user.registrationAdminRemarks ?? null,
    registrationRequestedFields: requested,
    pendingMobile: user.pendingMobile ?? null,
    pendingProfilePhoto: toPublicUrlIfR2(user.pendingProfilePhoto ?? null),
    community:
      typeof user.community === "string" && user.community.trim()
        ? user.community.trim()
        : null,
    kulam:
      typeof user.kulam === "string" && user.kulam.trim() ? user.kulam.trim() : null
  };
}

/**
 * Full profile for admin only.
 * Identity documents are private: govtIdFile is only ever exposed as a short-lived
 * signed GET URL, never a public CDN URL or a stored object key.
 */
export async function toAdminUser(user: User) {
  const govtIdFile = await toPrivateSignedUrlIfR2(user.govtIdFile);
  return {
    id: user.id,
    fullName: user.fullName,
    username: user.username ?? null,
    gender: user.gender,
    dob: user.dob,
    email: user.email,
    mobile: user.mobile,
    occupation: user.occupation,
    location: user.location,
    community: user.community,
    kulam: user.kulam,
    profilePhoto: toPublicUrlIfR2(user.profilePhoto ?? null),
    govtIdType: user.govtIdType,
    govtIdFile,
    status: user.status,
    signupProvider: user.signupProvider ?? AUTH_PROVIDERS.EXISTING_LOGIN,
    googleId: user.googleId ?? null,
    emailVerified: !!user.emailVerified,
    lastLoginProvider: user.lastLoginProvider ?? null,
    profileComplete: user.profileComplete !== false,
    linkedProviders: ensureLinkedProviders(user),
    loginSource: resolveLoginSource(user),
    bloodGroup: user.bloodGroup ?? null,
    education: user.education ?? null,
    jobTitle: user.jobTitle ?? null,
    company: user.company ?? null,
    workLocation: user.workLocation ?? null,
    skills: user.skills ?? null,
    city: user.city ?? null,
    district: user.district ?? null,
    communityRole: user.communityRole ?? null,
    profileVisibility: user.profileVisibility,
    allowConnectionRequests: user.allowConnectionRequests,
    registrationAdminRemarks: user.registrationAdminRemarks ?? null,
    registrationRequestedFields: Array.isArray(user.registrationRequestedFields)
      ? user.registrationRequestedFields
      : [],
    pendingMobile: user.pendingMobile ?? null,
    pendingProfilePhoto: toPublicUrlIfR2(user.pendingProfilePhoto ?? null),
    registrationResubmittedAt: user.registrationResubmittedAt
      ? user.registrationResubmittedAt.toISOString()
      : null,
    registrationReviewedAt: user.registrationReviewedAt
      ? user.registrationReviewedAt.toISOString()
      : null,
    deletedAt: user.deletedAt ? user.deletedAt.toISOString() : null,
    deletedBy: user.deletedBy ?? null,
    deleteReason: user.deleteReason ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt
  };
}

async function findByMobile(mobile: string): Promise<User | null> {
  return User.findOne({ where: { mobile } });
}

export const userService = {
  register,
  findByEmail,
  findByGoogleId,
  findByMobile,
  findById,
  toSafeUser,
  toAuthUser,
  toAdminUser
};
