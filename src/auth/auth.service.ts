import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import type { Env } from '../config/env.schema.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { readNumber } from './auth-config.js';
import { TERMS_VERSION } from './auth.constants.js';
import type { ClientDetails } from './client-info.decorator.js';
import { GymMemberLinkService } from './gym-member-link.service.js';
import { OtpService } from './otp.service.js';
import { generateRefreshToken, hashRefreshToken } from './token.crypto.js';
import { maskPhone } from './validation.js';

const POLICY_CONSENTS = ['TERMS', 'PRIVACY'] as const;

export interface VerifyOtpInput {
  phone: string;
  code: string;
  acceptedTerms?: boolean | undefined;
  device?: { name?: string | undefined; platform?: string | undefined } | undefined;
}

export interface LoginResult {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
  refreshExpiresAt: string;
  isNewUser: boolean;
  user: {
    id: string;
    username: string | null;
    name: string | null;
    avatarUrl: string | null;
    profileCompleted: boolean;
  };
}

function assertCanSignIn(status: string): void {
  if (status === 'SUSPENDED') {
    throw new ForbiddenException({
      code: 'ACCOUNT_SUSPENDED',
      message: 'This account has been suspended.',
    });
  }
  if (status === 'DELETED') {
    throw new ForbiddenException({
      code: 'ACCOUNT_DELETED',
      message: 'This account is no longer available.',
    });
  }
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlDays: number;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<Env, true>,
    private readonly otp: OtpService,
    private readonly jwt: JwtService,
    private readonly memberLinks: GymMemberLinkService,
  ) {
    this.accessTtlSeconds = readNumber(config, 'JWT_ACCESS_TTL_SECONDS');
    this.refreshTtlDays = readNumber(config, 'REFRESH_TTL_DAYS');
  }

  // Never throws: linking is best effort and must not block sign-in. Anything that fails is
  // retried automatically at the next sign-in, because unlinked rows stay unlinked.
  private async linkInvitedMemberships(
    userId: string,
    phone: string,
    ip: string | undefined,
  ): Promise<void> {
    try {
      await this.memberLinks.linkByPhone(userId, phone, ip);
    } catch (error) {
      this.logger.error(
        `Could not link invited memberships for ${maskPhone(phone)}`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  // Registration and login are the same flow: a valid OTP signs you in,
  // and creates the account first if the phone number is new.
  async verifyOtpAndSignIn(input: VerifyOtpInput, client: ClientDetails): Promise<LoginResult> {
    if (input.acceptedTerms !== true) {
      throw new BadRequestException({
        code: 'TERMS_NOT_ACCEPTED',
        message: 'You must accept the Terms and Privacy Policy to continue.',
      });
    }
    const { phone } = input;
    await this.otp.verifyOtp(phone, input.code);

    const now = new Date();
    const refreshToken = generateRefreshToken();
    const refreshExpiresAt = new Date(now.getTime() + this.refreshTtlDays * 86_400_000);

    const { user, session, isNewUser } = await this.prisma.$transaction(async (tx) => {
      let isNewUser = false;
      let user = await tx.user.findUnique({ where: { phone } });

      if (!user) {
        isNewUser = true;
        user = await tx.user.create({ data: { phone, phoneVerifiedAt: now } });
      } else {
        assertCanSignIn(user.status);
        if (!user.phoneVerifiedAt) {
          user = await tx.user.update({ where: { id: user.id }, data: { phoneVerifiedAt: now } });
        }
      }

      // Every verify carries an explicit acceptance (checked above). It is stored once per document and policy
      // version, so people who signed up earlier get a new record when TERMS_VERSION changes.
      const recorded = isNewUser
        ? []
        : await tx.consentRecord.findMany({
            where: { userId: user.id, type: { in: [...POLICY_CONSENTS] }, version: TERMS_VERSION, revokedAt: null },
            select: { type: true },
          });
      const userId = user.id;
      const missing = POLICY_CONSENTS.filter((type) => !recorded.some((row) => row.type === type));
      if (missing.length > 0) {
        await tx.consentRecord.createMany({
          data: missing.map((type) => ({ userId, type, version: TERMS_VERSION, grantedAt: now, ip: client.ip ?? null })),
        });
      }

      const session = await tx.session.create({
        data: {
          userId: user.id,
          refreshTokenHash: hashRefreshToken(refreshToken),
          deviceName: input.device?.name ?? client.userAgent?.slice(0, 200) ?? null,
          platform: input.device?.platform ?? null,
          ip: client.ip ?? null,
          expiresAt: refreshExpiresAt,
        },
      });

      return { user, session, isNewUser };
    });

    // Best effort: connect memberships that were created for this phone number in advance.
    // It runs on every sign-in (not only the first) and never throws, so it cannot block sign-in.
    await this.linkInvitedMemberships(user.id, phone, client.ip);

    const accessToken = await this.jwt.signAsync(
      { sub: user.id, sid: session.id },
      { expiresIn: this.accessTtlSeconds },
    );

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: this.accessTtlSeconds,
      refreshExpiresAt: refreshExpiresAt.toISOString(),
      isNewUser,
      user: {
        id: user.id,
        username: user.username,
        name: user.name,
        avatarUrl: user.avatarUrl,
        profileCompleted: user.profileCompletedAt !== null,
      },
    };
  }
}
