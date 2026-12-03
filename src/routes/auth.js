const express = require('express');
const jwt = require('jsonwebtoken');

const crypto = require('crypto');
const { User, StaffProfile, OtpVerify, OrgAccount, ChannelPartner, Subscription, Plan, RefreshToken, LocationPing } = require('../models');
const { logAudit } = require('../utils/auditLogger');
const otpStore = require('../otpStore');
const { getJwtSecret } = require('../utils/jwtSecret');
const { REFRESH_TOKEN_MS, getRefreshTokenExpiresAt } = require('../utils/refreshTokenTtl');
const { consumeImpersonationCode } = require('../utils/impersonationStore');
const { hashPassword, verifyPassword, validateNewPassword } = require('../utils/password');
const { sendPasswordResetOtpEmail } = require('../services/emailService');
const { authRequired } = require('../middleware/auth');

// Minimal SMS sender using the provided HTTP API
async function sendSmsViaGateway({ phoneE164, code, purpose }) {
  try {
    const API_URL = process.env.SMS_API_URL || 'http://182.18.162.128/api/mt/SendSMS';
    const APIKEY = process.env.SMS_APIKEY || '';
    const SENDERID = process.env.SMS_SENDERID || 'INDPGS';
    const ROUTE = process.env.SMS_ROUTE || '08';
    const CHANNEL = 'Trans';
    const DCS = '0';
    const FLASH = '0';

    if (!APIKEY) return { ok: false, reason: 'missing_apikey' };

    // Compose message: keep OTP clearly visible; SMS Autofill works on iOS by oneTimeCode
    // For Android SMS Retriever API, a hash is needed – not added here to avoid extra deps.
    // Commented out isReset split because SMS provider/DLT only approves the reset password template text
    // const isReset = String(purpose || '').toLowerCase() === 'reset';
    // const text = isReset
    //   ? `Dear customer, the one time password to reset your password is ${code}. This OTP will expire in 5 minutes. Thinktech Software company`
    //   : `Dear customer, your login OTP is ${code}. This OTP will expire in 5 minutes. Thinktech Software company`;
    const text = `Dear customer, the one time password to reset your password is ${code}. This OTP will expire in 5 minutes. Thinktech Software company`;

    const url = new URL(API_URL);
    url.searchParams.set('APIKEY', APIKEY);
    url.searchParams.set('senderid', SENDERID);
    url.searchParams.set('channel', CHANNEL);
    url.searchParams.set('DCS', DCS);
    url.searchParams.set('flashsms', FLASH);
    url.searchParams.set('number', phoneE164);
    url.searchParams.set('text', text);
    url.searchParams.set('route', ROUTE);

    const resp = await fetch(url.toString());
    return { ok: resp.ok };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

const router = express.Router();
const { authLimiter } = require('../middlewares/rateLimiter');

const checkPhoneLockout = (users) => {
  const now = new Date();
  for (const user of users) {
    if (user.lockoutUntil && new Date(user.lockoutUntil) > now) {
      const remainingMinutes = Math.ceil((new Date(user.lockoutUntil) - now) / 60000);
      return { locked: true, remainingMinutes };
    }
  }
  return { locked: false };
};

const recordFailedAttempt = async (users) => {
  for (const user of users) {
    const attempts = (user.failedLoginAttempts || 0) + 1;
    const updates = { failedLoginAttempts: attempts };
    if (attempts >= 5) {
      updates.lockoutUntil = new Date(Date.now() + 15 * 60 * 1000); // 15 minutes lockout
    }
    await user.update(updates);
  }
};

const recordSuccessfulAttempt = async (users) => {
  for (const user of users) {
    if (user.failedLoginAttempts > 0 || user.lockoutUntil) {
      await user.update({ failedLoginAttempts: 0, lockoutUntil: null });
    }
  }
};

/** Same org/subscription rules as password login (null = allowed). */
async function getOrgLoginBlockReason(user) {
  if (!user || user.role === 'superadmin' || user.role === 'channel_partner' || !user.orgAccountId) {
    return null;
  }
  const org = user.orgAccount || await OrgAccount.findByPk(user.orgAccountId);
  if (!org || org.status !== 'ACTIVE') {
    return { status: 403, message: 'Organization disabled' };
  }
  const now = new Date();
  const sub = await Subscription.findOne({
    where: { orgAccountId: org.id, status: 'ACTIVE' },
    order: [['endAt', 'DESC']],
  });
  if (!sub || new Date(sub.endAt) < now) {
    return { status: 402, message: 'your Plan Expired pls renew' };
  }
  return null;
}

/** Before login OTP: block if no active user can authenticate (multi-org: allow if any org is OK). */
async function assertPhoneEligibleForLoginOtp(allUsers) {
  const activeUsers = allUsers.filter((u) => u.active !== false);
  if (!activeUsers.length) {
    return { status: 403, message: 'User disabled' };
  }

  const privileged = activeUsers.filter(
    (u) => u.role === 'superadmin' || u.role === 'channel_partner' || !u.orgAccountId
  );
  if (privileged.length) return null;

  const orgUsers = activeUsers.filter((u) => u.orgAccountId);
  let sawDisabledOrg = false;
  let sawExpiredPlan = false;

  for (const u of orgUsers) {
    const block = await getOrgLoginBlockReason(u);
    if (!block) return null;
    if (block.status === 403) sawDisabledOrg = true;
    if (block.status === 402) sawExpiredPlan = true;
  }

  if (sawDisabledOrg) return { status: 403, message: 'Organization disabled' };
  if (sawExpiredPlan) return { status: 402, message: 'your Plan Expired pls renew' };
  return { status: 403, message: 'User disabled' };
}

async function sendAuthResponse(user, req, res, extraJson = {}) {
  const secret = getJwtSecret();
  const profile = await StaffProfile.findOne({ where: { userId: user.id } });
  const name = profile?.name || null;
  const staffId = profile?.staffId || null;

  const isSuperadminPanel = !!req.body.isSuperadminPanel || user.role === 'superadmin';
  const orgAccountId = isSuperadminPanel ? null : user.orgAccountId;
  const isMobile = req.headers['x-app-platform'] === 'mobile-apk' || req.headers['x-app-platform'] === 'admin-apk';
  let isStaffPortal = !!req.body.isStaffPortal || req.body.portal === 'staff' || !!extraJson.isStaffPortal || String(req.body.orgId || '').startsWith('staff-');

  // WEB ACCESS CHECK FOR STAFF ROLE:
  // Restrict admin portal entry for staff (user role) if staff has NO assigned badges in that organization
  // Note: Staff portal is ALWAYS allowed for active staff members.
  if (!isMobile && !isSuperadminPanel && user.role === 'staff' && user.orgAccountId) {
    try {
      const { StaffBadge, Badge } = require('../models');
      const badgeCount = await StaffBadge.count({
        where: { userId: user.id, orgAccountId: user.orgAccountId, isActive: true },
        include: [{ model: Badge, as: 'badge', where: { isActive: true }, required: true }]
      });

      if (!isStaffPortal) {
        if (req.body.portal === 'admin') {
          // Explicitly tried to enter Admin Management Portal without badges
          if (badgeCount === 0) {
            return res.status(403).json({
              success: false,
              message: "You don't have access to login"
            });
          }
        } else {
          // Direct login or unspecified portal:
          // If staff has no admin badges, default them to Staff Portal so they can access their dashboard
          if (badgeCount === 0) {
            isStaffPortal = true;
          }
        }
      }
    } catch (badgeErr) {
      console.error('[sendAuthResponse] Error checking staff web access badge:', badgeErr.message);
    }
  }

  // 1. Generate short-lived Access Token (15 minutes)
  const accessToken = jwt.sign(
    {
      id: user.id,
      role: user.role,
      phone: user.phone,
      name,
      staffId,
      orgAccountId,
      channelPartnerId: user.channelPartnerId,
      isSuperadminPanel,
      permissions: user.permissions
    },
    secret,
    { expiresIn: '15m' }
  );

  // 2. Generate Refresh Token
  const refreshToken = crypto.randomBytes(40).toString('hex');
  const expiresAt = getRefreshTokenExpiresAt();

  // Enforce concurrent session limit: max 3 active sessions
  try {
    const activeCount = await RefreshToken.count({ where: { userId: user.id } });
    if (activeCount >= 3) {
      // Find oldest session
      const oldest = await RefreshToken.findOne({
        where: { userId: user.id },
        order: [['createdAt', 'ASC']]
      });
      if (oldest) {
        await oldest.destroy();
      }
    }
  } catch (err) {
    console.error('[sendAuthResponse] Failed to enforce session limit:', err);
  }

  // Capture session metadata
  const ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || null;
  const userAgent = req.headers['user-agent'] || null;
  const deviceFingerprint = req.headers['x-device-fingerprint'] || null;

  // Store in database with metadata (non-fatal if id/AUTO_INCREMENT is broken on imported DBs)
  try {
    await RefreshToken.create({
      token: refreshToken,
      userId: user.id,
      expiresAt,
      ipAddress,
      userAgent,
      deviceFingerprint,
      lastActivityAt: new Date()
    });
  } catch (refreshErr) {
    console.error('[sendAuthResponse] RefreshToken.create failed (session still issued):', refreshErr?.original?.sqlMessage || refreshErr.message);
  }

  if (!isMobile) {
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: REFRESH_TOKEN_MS
    });

    return res.json({
      success: true,
      token: accessToken,
      user: {
        id: user.id,
        role: user.role,
        phone: user.phone,
        name,
        staffId,
        orgAccountId,
        channelPartnerId: user.channelPartnerId,
        isSuperadminPanel,
        isStaffPortal,
        permissions: user.permissions
      },
      ...extraJson
    });
  } else {
    // Mobile client: Return refresh token in the JSON body
    return res.json({
      success: true,
      token: accessToken,
      refreshToken: refreshToken,
      user: {
        id: user.id,
        role: user.role,
        phone: user.phone,
        name,
        staffId,
        orgAccountId,
        channelPartnerId: user.channelPartnerId,
        isSuperadminPanel,
        permissions: user.permissions
      },
      ...extraJson
    });
  }
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

async function consumeOtp(normalizedPhone, code) {
  const storeResult = otpStore.verifyOtp(String(normalizedPhone), String(code));
  const row = await OtpVerify.findOne({
    where: { phone: normalizedPhone },
    order: [['createdAt', 'DESC']],
  });

  if (storeResult.ok) {
    if (row && !row.consumedAt) {
      await row.update({ consumedAt: new Date() });
    }
    return true;
  }

  if (!row || row.consumedAt || String(row.code) !== String(code)) {
    return false;
  }
  if ((new Date() - new Date(row.createdAt)) > 10 * 60 * 1000) {
    return false;
  }
  await row.update({ consumedAt: new Date() });
  return true;
}

async function updatePasswordForPhone(normalizedPhone, passwordHash) {
  await User.update(
    { passwordHash, failedLoginAttempts: 0, lockoutUntil: null },
    { where: { phone: String(normalizedPhone) } }
  );
}

async function validateChannelPartnerMapping({ phone, channelPartnerId }) {
  const normalizedPhone = normalizePhone(phone);
  if (!normalizedPhone) return;

  const partner = await ChannelPartner.findOne({ where: { phone: String(normalizedPhone) } });
  if (!partner) return;

  const providedId = String(channelPartnerId || '').trim();
  if (!providedId || providedId !== String(partner.channelPartnerId || '')) {
    const err = new Error(`Channel Partner ID required for phone ${normalizedPhone}. Use ID ${partner.channelPartnerId}.`);
    err.statusCode = 400;
    throw err;
  }
}

/**
 * Syncs organization metadata (Brand, BusinessInfo, Admin Profile) from OrgAccount.
 * Used to repair/update legacy organizations during login.
 */
async function syncOrgMetadata(orgId, sequelize) {
  if (!orgId) return;
  try {
    const { OrgAccount, OrgBrand, OrgBusinessInfo, User, StaffProfile } = require('../models');
    const org = await OrgAccount.findByPk(orgId);
    if (!org) return;

    // 1. Sync OrgBrand
    const brand = await OrgBrand.findOne({ where: { orgAccountId: org.id } });
    if (!brand) {
      await OrgBrand.create({ displayName: org.name, active: true, orgAccountId: org.id });
    } else if (!brand.displayName || brand.displayName === 'Your Company Name') {
      await brand.update({ displayName: org.name });
    }

    // 2. Sync OrgBusinessInfo
    const info = await OrgBusinessInfo.findOne({ where: { orgAccountId: org.id } });
    const infoData = {
      state: org.state || null,
      city: org.city || null,
      addressLine1: org.address || null,
      active: true,
      orgAccountId: org.id
    };
    if (!info) {
      await OrgBusinessInfo.create(infoData);
    } else {
      // Update if missing critical info
      if (!info.state || !info.city || !info.addressLine1) {
        await info.update({
          state: info.state || org.state || null,
          city: info.city || org.city || null,
          addressLine1: info.addressLine1 || org.address || null
        });
      }
    }

    // 3. Sync Admin StaffProfile Email
    if (org.businessEmail) {
      const admins = await User.findAll({ where: { orgAccountId: org.id, role: 'admin' } });
      for (const admin of admins) {
        const profile = await StaffProfile.findOne({ where: { userId: admin.id } });
        if (profile) {
          if (!profile.email) {
            await profile.update({ email: org.businessEmail });
          }
        } else {
          await StaffProfile.create({
            userId: admin.id,
            orgAccountId: org.id,
            name: admin.name || 'Admin',
            email: org.businessEmail
          });
        }
      }
    }
  } catch (err) {
    console.error(`[SYNC ORG METADATA] Failed for org ${orgId}:`, err);
  }
}

router.post('/send-otp', authLimiter, async (req, res) => {
  try {
    const { phone, email, purpose } = req.body || {};
    const inputEmail = email || (phone && String(phone).includes('@') ? String(phone).trim() : null);

    // Email-based OTP for Password Reset
    if (inputEmail) {
      const normalizedEmail = String(inputEmail).trim().toLowerCase();
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(normalizedEmail)) {
        return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
      }

      // Strict validation: if phone is provided, verify phone and ensure email is associated with this phone
      const normalizedPhone = phone && !String(phone).includes('@') ? normalizePhone(phone) : null;
      let user = null;
      let userName = 'User';

      if (normalizedPhone) {
        if (normalizedPhone.length !== 10) {
          return res.status(400).json({ success: false, message: 'Please enter a valid 10-digit phone number' });
        }

        const phoneUsers = await User.findAll({
          where: { phone: String(normalizedPhone) },
          include: [
            { model: StaffProfile, as: 'profile' },
            { model: OrgAccount, as: 'orgAccount' }
          ]
        });

        if (!phoneUsers || phoneUsers.length === 0) {
          return res.status(404).json({ success: false, message: `No account found with phone number ${normalizedPhone}` });
        }

        // Check if normalizedEmail matches any user account under this phone
        const matchingUser = phoneUsers.find(u => {
          const profEmail = String(u.profile?.email || '').trim().toLowerCase();
          const orgEmail = String(u.orgAccount?.businessEmail || '').trim().toLowerCase();
          return profEmail === normalizedEmail || orgEmail === normalizedEmail;
        });

        if (!matchingUser) {
          return res.status(400).json({
            success: false,
            message: `The email "${normalizedEmail}" is not associated with phone number ${normalizedPhone}. Please enter the correct registered email for this phone.`
          });
        }

        user = matchingUser;
        userName = user.profile?.name || user.orgAccount?.name || 'User';
      } else {
        // Find user associated with this email
        // Check in StaffProfile
        const profile = await StaffProfile.findOne({
          where: { email: normalizedEmail },
          include: [{ model: User, as: 'user' }]
        });

        if (profile && profile.user) {
          user = profile.user;
          userName = profile.name || 'User';
        }

        // Check OrgAccount businessEmail if not found
        if (!user) {
          const org = await OrgAccount.findOne({ where: { businessEmail: normalizedEmail } });
          if (org) {
            user = await User.findOne({
              where: { orgAccountId: org.id, role: 'admin' },
              include: [{ model: StaffProfile, as: 'profile' }]
            });
            if (user) {
              userName = user.profile?.name || org.name || 'Admin';
            }
          }
        }
      }
      if (!user) {
        const org = await OrgAccount.findOne({ where: { businessEmail: normalizedEmail } });
        if (org) {
          user = await User.findOne({
            where: { orgAccountId: org.id, role: 'admin' },
            include: [{ model: StaffProfile, as: 'profile' }]
          });
          if (user) {
            userName = user.profile?.name || org.name || 'Admin';
          }
        }
      }

      if (!user) {
        return res.status(404).json({ success: false, message: 'No account found with this email address' });
      }

      if (user.active === false) {
        return res.status(403).json({ success: false, message: 'Your account is disabled. Contact your administrator.' });
      }

      const ttlMs = Number(process.env.OTP_TTL_MS || 5 * 60 * 1000);
      const fixed = process.env.OTP_DEV_CODE || '';
      const useFixed = String(process.env.OTP_USE_FIXED || '').toLowerCase() === 'true';
      const code = String(useFixed && fixed ? fixed : Math.floor(100000 + Math.random() * 900000));

      otpStore.setOtp(normalizedEmail, code, ttlMs);

      try {
        const expiresAt = new Date(Date.now() + ttlMs);
        const lastSentAt = new Date();
        const existing = await OtpVerify.findOne({ where: { phone: normalizedEmail }, order: [['createdAt', 'DESC']] });
        if (!existing) {
          await OtpVerify.create({ phone: normalizedEmail, code, expiresAt, consumedAt: null, lastSentAt });
        } else {
          await existing.update({ code, expiresAt, consumedAt: null, lastSentAt });
        }
      } catch (e) {}

      // Send Email OTP
      const emailResult = await sendPasswordResetOtpEmail(normalizedEmail, code, userName);

      let includeCode = String(process.env.OTP_INCLUDE_IN_RESPONSE || 'false') === 'true';

      return res.json({
        success: true,
        message: emailResult.success ? `OTP sent successfully to ${normalizedEmail}` : 'OTP generated',
        exists: true,
        ...(includeCode ? { otp: code } : {})
      });
    }

    if (!phone) {
      return res.status(400).json({ success: false, message: 'phone required' });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: 'phone required' });
    }

    let allUsers = await User.findAll({
      where: { phone: String(normalizedPhone) },
      include: [{ model: OrgAccount, as: 'orgAccount' }],
    });

    if (!allUsers || allUsers.length === 0) {
      const profiles = await StaffProfile.findAll({
        where: { phone: String(normalizedPhone) },
        include: [{ model: User, as: 'user', include: [{ model: OrgAccount, as: 'orgAccount' }] }],
      });
      const profileUsers = profiles.map((p) => p.user).filter(Boolean);
      if (profileUsers.length > 0) {
        allUsers = profileUsers;
      }
    }

    const otpPurpose = String(purpose || 'login').toLowerCase();

    // OTP tabhi jayega agar number database mai registered hai
    if (!allUsers || allUsers.length === 0) {
      if (otpPurpose !== 'signup') {
        return res.status(404).json({
          success: false,
          message: 'Mobile number is not registered. Please check your number or contact your administrator.',
        });
      }
    }

    const lockoutStatus = checkPhoneLockout(allUsers);
    if (lockoutStatus.locked) {
      return res.status(423).json({
        success: false,
        message: `Too many failed attempts. Account is temporarily locked. Try again in ${lockoutStatus.remainingMinutes} minutes.`
      });
    }

    if (otpPurpose === 'reset') {
      if (!allUsers.some((u) => u.active !== false)) {
        return res.status(403).json({ success: false, message: 'User disabled' });
      }
    } else {
      const block = await assertPhoneEligibleForLoginOtp(allUsers);
      if (block) {
        return res.status(block.status).json({ success: false, message: block.message });
      }
    }

    const ttlMs = Number(process.env.OTP_TTL_MS || 5 * 60 * 1000);
    const fixed = process.env.OTP_DEV_CODE || '';
    const useFixed = String(process.env.OTP_USE_FIXED || '').toLowerCase() === 'true';
    let code = String(useFixed && fixed ? fixed : Math.floor(100000 + Math.random() * 900000));

    if (String(process.env.NODE_ENV || 'development') !== 'production' && normalizedPhone === '1231231232') {
      code = '123456';
    }

    otpStore.setOtp(String(normalizedPhone), code, ttlMs);
    // Also persist in DB for audit/autofill support (OtpVerify table)
    try {
      const expiresAt = new Date(Date.now() + ttlMs);
      const lastSentAt = new Date();
      const existing = await OtpVerify.findOne({ where: { phone: normalizedPhone }, order: [['createdAt', 'DESC']] });
      if (!existing) {
        await OtpVerify.create({ phone: normalizedPhone, code, expiresAt, consumedAt: null, lastSentAt });
      } else {
        await existing.update({ code, expiresAt, consumedAt: null, lastSentAt });
      }
    } catch (e) {
      // non-fatal
    }

    // Attempt SMS send if credentials configured; gateway expects the raw local number per user example
    const smsResult = await sendSmsViaGateway({ phoneE164: normalizedPhone, code, purpose });



    let includeCode = String(process.env.OTP_INCLUDE_IN_RESPONSE || 'false') === 'true';
    if (String(process.env.NODE_ENV || 'development') !== 'production' && normalizedPhone === '1231231232') {
      includeCode = false;
    }

    const exists = allUsers.length > 0;
    return res.json({ success: true, message: smsResult.ok ? 'OTP sent' : 'OTP generated', exists, ...(includeCode ? { otp: code } : {}) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to send OTP' });
  }
});

// Dev-only helper to fetch the latest OTP for a phone (for web autofill during development)
router.get('/otp/latest', async (req, res) => {
  try {
    const isDev = String(process.env.NODE_ENV || 'development') !== 'production';
    const otpInclude = String(process.env.OTP_INCLUDE_IN_RESPONSE || 'true').toLowerCase().startsWith('true');
    const expose = isDev || otpInclude;
    if (!expose) return res.status(404).json({ success: false, message: 'Not found' });

    const phone = req.query?.phone;
    if (!phone) return res.status(400).json({ success: false, message: 'phone required' });
    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) return res.status(400).json({ success: false, message: 'phone required' });

    const row = await OtpVerify.findOne({
      where: { phone: normalizedPhone },
      order: [['updatedAt', 'DESC']],
    });
    if (!row || normalizedPhone === '1231231232') {
      const devCode = isDev ? (process.env.OTP_DEV_CODE || '123456') : null;
      return res.json({ success: true, otp: devCode });
    }
    const notExpired = new Date(row.expiresAt).getTime() > Date.now();
    return res.json({ success: true, otp: notExpired ? row.code : (isDev ? (process.env.OTP_DEV_CODE || '123456') : null) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to fetch OTP' });
  }
});

router.post('/verify-otp', authLimiter, async (req, res) => {
  try {
    const { phone, code } = req.body || {};
    if (!phone || !code) {
      return res.status(400).json({ success: false, message: 'phone and code required' });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: 'phone and code required' });
    }

    const { orgId } = req.body || {};
    const allUsers = await User.findAll({
      where: { phone: String(normalizedPhone) },
      include: [{ model: OrgAccount, as: 'orgAccount' }]
    });

    const lockoutStatus = checkPhoneLockout(allUsers);
    if (lockoutStatus.locked) {
      return res.status(423).json({
        success: false,
        message: `Too many failed attempts. Account is temporarily locked. Try again in ${lockoutStatus.remainingMinutes} minutes.`
      });
    }

    // Validate OTP
    let v = otpStore.verifyOtp(String(normalizedPhone), String(code), { keep: (!orgId && allUsers.length > 1) });
    if (!v.ok) {
      const row = await OtpVerify.findOne({ where: { phone: normalizedPhone, code: String(code) }, order: [['createdAt', 'DESC']] });
      if (!row || row.consumedAt || (new Date() - new Date(row.createdAt)) > 10 * 60 * 1000) {
        await recordFailedAttempt(allUsers);
        logAudit({
          req,
          action: 'LOGIN_FAILURE',
          remarks: `Failed login attempt for phone ${normalizedPhone}. Invalid or expired OTP.`,
          overrides: { userPhone: normalizedPhone }
        });
        return res.status(400).json({ success: false, message: 'Invalid or expired OTP' });
      }
      if (!orgId && allUsers.length > 1) {
        // Don't consume yet
      } else {
        await row.update({ consumedAt: new Date() });
      }
    }

    // Success: clear failed attempts
    await recordSuccessfulAttempt(allUsers);

    if (allUsers.length === 0) {
      return res.json({ success: true, requireSignup: true, phone: normalizedPhone });
    }

    const isMobileApk = req.headers['x-app-platform'] === 'mobile-apk';

    console.log(`Verify-OTP: Found ${allUsers.length} users for phone ${normalizedPhone}. Platform: ${isMobileApk ? 'Mobile' : 'Web'}`);

    let user;
    const hasSuperAccess = allUsers.some(u => {
      let perms = u.permissions;
      if (typeof perms === 'string') {
        try { perms = JSON.parse(perms); } catch (e) { }
      }
      const isSuper = u.role === 'superadmin' || (perms && perms.superadmin_access === true);
      console.log(`Checking user ID ${u.id}: role=${u.role}, superAccess=${isSuper}, permsType=${typeof perms}`);
      return isSuper;
    });

    console.log(`Verify-OTP: hasSuperAccess determined as ${hasSuperAccess}`);

    // NEW: Check if any user has 'create_org_tab' permission
    const { Badge, BadgePermission, StaffBadge } = require('../models');
    const createOrgAssignments = await StaffBadge.findAll({
      where: { userId: allUsers.map(u => u.id), isActive: true },
      include: [{
        model: Badge,
        as: 'badge',
        where: { isActive: true },
        include: [{
          model: BadgePermission,
          as: 'permissions',
          where: { permissionKey: 'create_org_tab' }
        }]
      }]
    });
    const hasCreateOrgAccess = createOrgAssignments.length > 0;
    console.log(`Verify-OTP: hasCreateOrgAccess determined as ${hasCreateOrgAccess} (found ${createOrgAssignments.length} assignments)`);

    // If exactly one user:
    if (allUsers.length === 1) {
      const singleUser = allUsers[0];
      const isGlobalSuper = singleUser.role === 'superadmin';
      const isPartner = singleUser.role === 'channel_partner';

      // For Mobile APK or Global Superadmin, allow direct login.
      // For Web users, force selection screen so OTP verification succeeds on login page, and access is checked when selecting company card.
      if (isMobileApk || (isGlobalSuper && !hasSuperAccess)) {
        console.log('Verify-OTP: Single user found, direct login allowed');
        user = singleUser;
      } else {
        console.log(`Verify-OTP: Forcing selection screen on web for role=${singleUser.role}`);
      }
    }



    if (!user) {
      // Auto-pick for mobile APK if multiple accounts exist
      if (isMobileApk && allUsers.length > 1) {
        // Try to find a regular staff user first
        user = allUsers.find(u => u.role === 'staff' && u.orgAccountId);
        // Fallback to any staff user
        if (!user) user = allUsers.find(u => u.role === 'staff');
        // Fallback to any superadmin staff
        if (!user) user = allUsers.find(u => {
          let p = u.permissions;
          if (typeof p === 'string') try { p = JSON.parse(p); } catch (_) { }
          return p && p.superadmin_access === true;
        });

        if (user) console.log(`Verify-OTP: Mobile APK auto-selected user ID ${user.id} (${user.role})`);
      }
    }

    if (!user) {
      console.log('Verify-OTP: Multiple accounts or admin access found, forcing selection screen');
      // Multiple users OR single admin (to allow "Add Organization" flow)
      if (!orgId) {
        // Return unique list of organizations
        const orgMap = new Map();
        for (const u of allUsers) {
          if (!u.orgAccountId) continue;

          if (u.role === 'staff') {
            let hasSidebarAccess = false;
            try {
              const { StaffBadge, Badge } = require('../models');
              const badgeCount = await StaffBadge.count({
                where: { userId: u.id, orgAccountId: u.orgAccountId, isActive: true },
                include: [{ model: Badge, as: 'badge', where: { isActive: true }, required: true }]
              });
              hasSidebarAccess = badgeCount > 0;
            } catch (_) {}

            const baseName = u.orgAccount?.name || `Organization ${u.orgAccountId}`;

            // If staff has sidebar permissions, provide Admin Management Portal card
            if (hasSidebarAccess) {
              const adminKey = `admin-${u.orgAccountId}`;
              if (!orgMap.has(adminKey)) {
                orgMap.set(adminKey, {
                  id: u.orgAccountId,
                  orgAccountId: u.orgAccountId,
                  name: `${baseName} (Management Portal)`,
                  role: 'staff',
                  portal: 'admin',
                  isStaffPortal: false,
                  hasSidebarAccess: true
                });
              }
            }

            // Always provide Staff Portal card for staff
            const staffKey = `staff-${u.orgAccountId}`;
            if (!orgMap.has(staffKey)) {
              orgMap.set(staffKey, {
                id: `staff-${u.orgAccountId}`,
                orgAccountId: u.orgAccountId,
                name: `${baseName} (Staff Portal)`,
                role: 'staff',
                portal: 'staff',
                isStaffPortal: true,
                hasSidebarAccess
              });
            }
          } else {
            const key = `${u.orgAccountId}-${u.role}`;
            if (!orgMap.has(key)) {
              orgMap.set(key, {
                id: u.orgAccountId,
                orgAccountId: u.orgAccountId,
                name: u.orgAccount?.name || `Organization ${u.orgAccountId}`,
                role: u.role,
                portal: 'admin',
                isStaffPortal: false
              });
            }
          }
          syncOrgMetadata(u.orgAccountId, req.app.get('sequelize')).catch(() => { });
        }

        const selectableOrgs = Array.from(orgMap.values());

        // If there's a superadmin/partner without orgId, OR a user with superadmin_access permission, they should be selectable
        const othersMap = new Map();
        allUsers.forEach(u => {
          let perms = u.permissions;
          if (typeof perms === 'string') {
            try { perms = JSON.parse(perms); } catch (e) { }
          }
          const isSuper = u.role === 'superadmin' || (perms && perms.superadmin_access === true);
          const isPartner = u.role === 'channel_partner';

          if (isSuper) {
            if (!othersMap.has('superadmin')) {
              othersMap.set('superadmin', {
                id: `superadmin-${u.id}`, // Unique ID
                name: 'Super Admin Permissions',
                role: u.role,
                isSuperadminPanel: true
              });
            }
          } else if (isPartner || !u.orgAccountId) {
            const key = isPartner ? 'partner' : `no-org-${u.role}`;
            if (!othersMap.has(key)) {
              othersMap.set(key, {
                id: isPartner ? `partner-${u.id}` : `panel-${u.id}`,
                name: isPartner ? 'Channel Partner Panel' : `Panel (${u.role})`,
                role: u.role,
                isSuperadminPanel: false
              });
            }
          }
        });

        const others = Array.from(othersMap.values());

        const secret = getJwtSecret();
        const tempToken = jwt.sign(
          { phone: normalizedPhone },
          secret,
          { expiresIn: '1h' }
        );

        logAudit({
          req,
          action: 'LOGIN_SELECTION_REQUIRED',
          remarks: `Multiple accounts found for phone ${normalizedPhone}. Prompting selection screen.`,
          overrides: { userPhone: normalizedPhone }
        });

        return res.json({
          success: true,
          requireSelection: true,
          token: tempToken,
          organizations: [...selectableOrgs, ...others],
          canCreateOrg: hasCreateOrgAccess || allUsers.some(u => u.role === 'admin')
        });
      } else {
        // Find the specific user for this org
        if (req.body.isSuperadminPanel) {
          // If it's a superadmin panel selection, find the user with superadmin_access
          user = allUsers.find(u => {
            let perms = u.permissions;
            if (typeof perms === 'string') {
              try { perms = JSON.parse(perms); } catch (e) { }
            }
            return u.role === 'superadmin' || (perms && perms.superadmin_access === true);
          });
        } else if (String(orgId).startsWith('superadmin-')) {
          const userId = orgId.split('-')[1];
          user = allUsers.find(u => String(u.id) === String(userId));
        } else if (String(orgId).startsWith('partner-')) {
          const userId = orgId.split('-')[1];
          user = allUsers.find(u => String(u.id) === String(userId));
        } else if (String(orgId).startsWith('panel-')) {
          const userId = orgId.split('-')[1];
          user = allUsers.find(u => String(u.id) === String(userId));
        } else if (String(orgId).startsWith('staff-')) {
          const effOrgId = orgId.split('-')[1];
          user = allUsers.find(u => (String(u.orgAccountId) === String(effOrgId) || (effOrgId === 'null' && !u.orgAccountId)) && u.role === 'staff' && u.active) || 
                 allUsers.find(u => (String(u.orgAccountId) === String(effOrgId) || (effOrgId === 'null' && !u.orgAccountId)) && u.role === 'staff') ||
                 allUsers.find(u => String(u.orgAccountId) === String(effOrgId));
        } else {
          user = allUsers.find(u => (String(u.orgAccountId) === String(orgId) || (orgId === 'null' && !u.orgAccountId)) && u.active) || 
                 allUsers.find(u => String(u.orgAccountId) === String(orgId) || (orgId === 'null' && !u.orgAccountId));
        }

        if (!user) {
          return res.status(400).json({ success: false, message: 'Invalid organization selection' });
        }
      }
    }

    if (user.active === false) {
      return res.status(403).json({ success: false, message: 'User disabled' });
    }

    // Subscription/Org enforcement on OTP login for non-superadmin and non-partner
    if (user && user.role !== 'superadmin' && user.role !== 'channel_partner') {
      try {
        const { OrgAccount, Subscription, Plan } = require('../models');
        const org = await OrgAccount.findByPk(user.orgAccountId);
        if (!org || org.status !== 'ACTIVE') {
          return res.status(403).json({ success: false, message: 'Organization disabled' });
        }
        const now = new Date();
        const sub = await Subscription.findOne({
          where: { orgAccountId: org.id, status: 'ACTIVE' },
          order: [['endAt', 'DESC']],
          include: [{ model: Plan, as: 'plan' }],
        });
        if (!sub || new Date(sub.endAt) < now) {
          return res.status(402).json({ success: false, message: 'your Plan Expired pls renew' });
        }
      } catch (_) { }
    }

    const isActuallySuperPanel = Boolean(req.body?.isSuperadminPanel || !user.orgAccountId);

    const { latitude, longitude, address, accuracy } = req.body || {};
    let hasLocation = false;
    let lat = null;
    let lng = null;
    if (latitude !== undefined && longitude !== undefined) {
      lat = Number(latitude);
      lng = Number(longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        hasLocation = true;
        await LocationPing.create({
          userId: user.id,
          latitude: lat,
          longitude: lng,
          accuracyMeters: accuracy ? Number(accuracy) : null,
          address: address || null,
          source: 'login'
        }).catch(err => console.error('[verify-otp] LocationPing creation failed:', err));
      }
    }

    logAudit({
      req,
      action: 'LOGIN_SUCCESS',
      remarks: `User ${user.name || user.phone} logged in successfully via OTP. Role: ${user.role}.`,
      details: {
        platform: req.headers['x-app-platform'] || 'web',
        latitude: hasLocation ? lat : null,
        longitude: hasLocation ? lng : null,
        address: address || null,
        accuracy: accuracy || null
      },
      overrides: {
        userId: user.id,
        orgAccountId: isActuallySuperPanel ? null : user.orgAccountId,
        userPhone: user.phone,
        performedBy: user.name || `User (${user.phone})`
      }
    });

    return sendAuthResponse(user, req, res);
  } catch (e) {
    console.error('[verify-otp] EXCEPTION:', e.message, e.stack?.split('\n')[1]);
    return res.status(500).json({ success: false, message: 'Failed to verify OTP' });
  }
});

async function buildOrganizationsForUsers(allUsers) {
  const orgMap = new Map();
  for (const u of allUsers) {
    if (!u.orgAccountId) continue;
    if (u.role === 'staff') {
      let hasSidebarAccess = false;
      try {
        const { StaffBadge, Badge } = require('../models');
        const badgeCount = await StaffBadge.count({
          where: { userId: u.id, orgAccountId: u.orgAccountId, isActive: true },
          include: [{ model: Badge, as: 'badge', where: { isActive: true }, required: true }]
        });
        hasSidebarAccess = badgeCount > 0;
      } catch (_) {}

      const baseName = u.orgAccount?.name || `Organization ${u.orgAccountId}`;
      if (hasSidebarAccess) {
        const adminKey = `admin-${u.orgAccountId}`;
        if (!orgMap.has(adminKey)) {
          orgMap.set(adminKey, {
            id: u.orgAccountId,
            orgAccountId: u.orgAccountId,
            name: `${baseName} (Management Portal)`,
            role: 'staff',
            portal: 'admin',
            isStaffPortal: false,
            hasSidebarAccess: true
          });
        }
      }
      const staffKey = `staff-${u.orgAccountId}`;
      if (!orgMap.has(staffKey)) {
        orgMap.set(staffKey, {
          id: `staff-${u.orgAccountId}`,
          orgAccountId: u.orgAccountId,
          name: `${baseName} (Staff Portal)`,
          role: 'staff',
          portal: 'staff',
          isStaffPortal: true,
          hasSidebarAccess
        });
      }
    } else {
      const key = `${u.orgAccountId}-${u.role}`;
      if (!orgMap.has(key)) {
        orgMap.set(key, {
          id: u.orgAccountId,
          orgAccountId: u.orgAccountId,
          name: u.orgAccount?.name || `Organization ${u.orgAccountId}`,
          role: u.role,
          portal: 'admin',
          isStaffPortal: false
        });
      }
    }
  }

  const selectableOrgs = Array.from(orgMap.values());
  const others = allUsers.filter(u => {
    let perms = u.permissions;
    if (typeof perms === 'string') {
      try { perms = JSON.parse(perms); } catch (e) { }
    }
    return !u.orgAccountId || (perms && perms.superadmin_access === true);
  }).map(u => {
    let perms = u.permissions;
    if (typeof perms === 'string') {
      try { perms = JSON.parse(perms); } catch (e) { }
    }
    const isSuper = u.role === 'superadmin' || (perms && perms.superadmin_access === true);
    const isPartner = u.role === 'channel_partner';
    return {
      id: isSuper ? `superadmin-${u.id}` : (isPartner ? `partner-${u.id}` : (u.orgAccountId ? u.orgAccountId : `panel-${u.id}`)),
      name: isSuper ? 'Super Admin Permissions' : (isPartner ? 'Channel Partner Panel' : `Panel (${u.role})`),
      role: u.role,
      isSuperadminPanel: isSuper
    };
  });

  const canCreateOrg = allUsers.some(u => {
    if (u.role === 'admin') return true;
    let p = u.permissions;
    if (typeof p === 'string') { try { p = JSON.parse(p); } catch (_) {} }
    return !!(p && p.add_organization === true);
  });

  return {
    organizations: [...selectableOrgs, ...others],
    canCreateOrg
  };
}

router.get('/my-organizations', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }
    const token = authHeader.split(' ')[1];
    const secret = getJwtSecret();
    let decoded;
    try {
      decoded = jwt.verify(token, secret);
    } catch (err) {
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }

    let phone = decoded.phone;
    if (!phone && decoded.id) {
      const u = await User.findByPk(decoded.id);
      phone = u?.phone;
    }
    if (!phone) {
      return res.status(401).json({ success: false, message: 'Invalid session' });
    }

    const normalizedPhone = normalizePhone(phone);
    const allUsers = await User.findAll({
      where: {
        [require('sequelize').Op.or]: [
          { phone: String(phone) },
          { phone: String(normalizedPhone) }
        ]
      },
      include: [{ model: OrgAccount, as: 'orgAccount' }],
      order: [['id', 'ASC']]
    });

    const { organizations, canCreateOrg } = await buildOrganizationsForUsers(allUsers);
    return res.json({
      success: true,
      phone: normalizedPhone,
      organizations,
      canCreateOrg
    });
  } catch (e) {
    console.error('GET /auth/my-organizations failed:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch organizations' });
  }
});

router.post('/switch-account', async (req, res) => {
  try {
    const { orgId } = req.body;
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const token = authHeader.split(' ')[1];
    const secret = getJwtSecret();
    let decoded;
    try {
      decoded = jwt.verify(token, secret);
    } catch (err) {
      console.error('Switch account token verify failed:', err);
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }

    const phone = decoded.phone;
    if (!phone) return res.status(401).json({ success: false, message: 'Invalid session' });

    // Find all users with this phone number - using already imported models
    const allUsers = await User.findAll({ where: { phone: String(phone) } });

    // Find the specific user for the requested orgId
    let user;
    if (req.body.isSuperadminPanel) {
      user = allUsers.find(u => {
        let perms = u.permissions;
        if (typeof perms === 'string') {
          try { perms = JSON.parse(perms); } catch (e) { }
        }
        return u.role === 'superadmin' || (perms && perms.superadmin_access === true);
      });
    } else if (String(orgId).startsWith('superadmin-')) {
      const userId = orgId.split('-')[1];
      user = allUsers.find(u => String(u.id) === String(userId));
    } else if (String(orgId).startsWith('partner-')) {
      const userId = orgId.split('-')[1];
      user = allUsers.find(u => String(u.id) === String(userId));
    } else if (String(orgId).startsWith('panel-')) {
      const userId = orgId.split('-')[1];
      user = allUsers.find(u => String(u.id) === String(userId));
    } else if (String(orgId).startsWith('staff-')) {
      const effOrgId = orgId.split('-')[1];
      user = allUsers.find(u => (String(u.orgAccountId) === String(effOrgId) || (effOrgId === 'null' && !u.orgAccountId)) && u.role === 'staff' && u.active) || 
             allUsers.find(u => (String(u.orgAccountId) === String(effOrgId) || (effOrgId === 'null' && !u.orgAccountId)) && u.role === 'staff') ||
             allUsers.find(u => String(u.orgAccountId) === String(effOrgId));
    } else {
      user = allUsers.find(u => (String(u.orgAccountId) === String(orgId) || (orgId === 'null' && !u.orgAccountId)) && u.active) || 
             allUsers.find(u => String(u.orgAccountId) === String(orgId) || (orgId === 'null' && !u.orgAccountId));
    }

    if (!user) {
      console.error('Account not found for phone:', phone, 'orgId:', orgId, 'isSuperadminPanel:', req.body.isSuperadminPanel);
      return res.status(400).json({ success: false, message: 'Account not found for this organization' });
    }

    if (user.active === false) return res.status(403).json({ success: false, message: 'User disabled' });

    // Sync metadata on switch
    if (user.orgAccountId) {
      syncOrgMetadata(user.orgAccountId, req.app.get('sequelize')).catch(() => { });
    }

    logAudit({
      req,
      action: 'ACCOUNT_SWITCH',
      remarks: `User switched account/org to ${req.body.isSuperadminPanel ? 'Superadmin Panel' : 'Org ID ' + orgId}.`,
      overrides: {
        userId: user.id,
        orgAccountId: req.body.isSuperadminPanel ? null : user.orgAccountId,
        userPhone: user.phone,
        performedBy: user.name || `User (${user.phone})`
      }
    });

    return sendAuthResponse(user, req, res);
  } catch (e) {
    console.error('Switch account failed:', e);
    return res.status(500).json({ success: false, message: 'Failed to switch account' });
  }
});

router.post('/add-organization', async (req, res) => {
  try {
    const { name, address, businessEmail } = req.body;
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ success: false, message: 'Unauthorized' });

    const token = authHeader.split(' ')[1];
    const secret = getJwtSecret();
    let decoded;
    try {
      decoded = jwt.verify(token, secret);
    } catch (err) {
      return res.status(401).json({ success: false, message: 'Invalid token' });
    }

    const phone = decoded.phone;
    if (!phone) return res.status(401).json({ success: false, message: 'Invalid session' });

    // 1. Normalize phone (last 10 digits to be safe)
    const normalizedPhone = phone.length > 10 ? phone.slice(-10) : phone;

    // Identify the owner phone for the new organization
    let ownerPhone = String(normalizedPhone);
    let parentAdminUser = null;

    // Robust Inheritance: Find all organizations this phone belongs to
    const allMemberships = await User.findAll({
      where: {
        [require('sequelize').Op.or]: [
          { phone: String(phone) },
          { phone: String(normalizedPhone) }
        ]
      }
    });

    // Strategy:
    // 1. If currently in an organization (decoded.orgAccountId), prioritize that parent.
    // 2. Otherwise, check if user is an 'admin' in ANY organization (they are a parent themselves).
    // 3. Otherwise, check if user is a 'staff' in ANY organization (they are a child of some parent).

    const currentOrgId = decoded.orgAccountId;
    const currentMembership = currentOrgId ? allMemberships.find(m => String(m.orgAccountId) === String(currentOrgId)) : null;

    // A. Identify Owner Phone via Current Context (Most Reliable)
    if (currentOrgId) {
      try {
        const currentOrg = await OrgAccount.findByPk(currentOrgId);
        if (currentOrg && currentOrg.phone) {
          ownerPhone = currentOrg.phone;
          console.log(`Inheriting owner phone ${ownerPhone} from current organization ${currentOrgId}`);
        }
      } catch (e) { console.error('Error fetching current org for inheritance:', e); }
    }

    // B. Fallback Strategy (Legacy/Outside Context)
    if (!ownerPhone || ownerPhone === normalizedPhone) {
      if (currentMembership && currentMembership.role === 'staff') {
        // User is staff of the current org, inherit from its admin
        parentAdminUser = await User.findOne({
          where: { orgAccountId: currentOrgId, role: 'admin' },
          order: [['createdAt', 'ASC']]
        });
        if (parentAdminUser && parentAdminUser.phone) {
          ownerPhone = String(parentAdminUser.phone);
        }
      } else {
        // Selection screen or unknown context: PRIORITIZE STAFF ROLE for inheritance
        const staffRole = allMemberships.find(m => m.role === 'staff' && m.orgAccountId);
        if (staffRole) {
          parentAdminUser = await User.findOne({
            where: { orgAccountId: staffRole.orgAccountId, role: 'admin' },
            order: [['createdAt', 'ASC']]
          });
          if (parentAdminUser && parentAdminUser.phone) {
            ownerPhone = String(parentAdminUser.phone);
          }
        } else {
          // If not a staff anywhere, check if they are an admin of an EXISTING org
          const adminRole = allMemberships.find(m => m.role === 'admin' && m.orgAccountId);
          if (adminRole) {
            const existingOrg = await OrgAccount.findByPk(adminRole.orgAccountId);
            if (existingOrg && existingOrg.phone) {
               ownerPhone = existingOrg.phone;
            } else {
               ownerPhone = String(normalizedPhone);
            }
            parentAdminUser = adminRole;
          }
        }
      }
    }

    // Resolve Parent Admin User for Subscription Inheritance if not already found
    if (!parentAdminUser && ownerPhone) {
       parentAdminUser = await User.findOne({
         where: { phone: ownerPhone, role: 'admin' },
         order: [['createdAt', 'ASC']]
       });
    }

    // Find an existing user to copy password hash and name
    // Search both exact and normalized
    const existingUser = await User.findOne({
      where: {
        [require('sequelize').Op.or]: [
          { phone: String(phone) },
          { phone: String(normalizedPhone) }
        ]
      }
    });

    if (!existingUser) {
      console.error('No existing user found for phone:', phone);
      return res.status(400).json({ success: false, message: 'Existing account not found' });
    }

    const profile = await StaffProfile.findOne({ where: { userId: existingUser.id } });

    console.log('Creating organization. Owner phone:', ownerPhone, 'Created by:', normalizedPhone);

    // Create Org with the owner's phone (Parent Admin's phone if staff created it)
    const org = await OrgAccount.create({
      name,
      address,
      businessEmail,
      phone: ownerPhone,
      status: 'ACTIVE',
      createdBy: decoded.id
    });

    console.log('New Org created:', org.id);

    // Plan/Subscription Inheritance
    if (parentAdminUser && parentAdminUser.orgAccountId) {
      try {
        const { Subscription } = require('../models');
        const parentSub = await Subscription.findOne({
          where: { orgAccountId: parentAdminUser.orgAccountId, status: 'ACTIVE' },
          order: [['createdAt', 'DESC']]
        });

        if (parentSub) {
          console.log(`Inheriting subscription from Parent Org ${parentAdminUser.orgAccountId} to New Org ${org.id}`);
          await Subscription.create({
            orgAccountId: org.id,
            planId: parentSub.planId,
            startAt: new Date(),
            endAt: parentSub.endAt || new Date(new Date().setFullYear(new Date().getFullYear() + 1)), // Default 1 year if missing
            status: 'ACTIVE',
            staffLimit: parentSub.staffLimit,
            maxGeolocationStaff: parentSub.maxGeolocationStaff,
            salesEnabled: parentSub.salesEnabled,
            geolocationEnabled: parentSub.geolocationEnabled,
            expenseEnabled: parentSub.expenseEnabled,
            payrollEnabled: parentSub.payrollEnabled,
            performanceEnabled: parentSub.performanceEnabled,
            aiReportsEnabled: parentSub.aiReportsEnabled,
            aiAssistantEnabled: parentSub.aiAssistantEnabled,
            taskManagementEnabled: parentSub.taskManagementEnabled,
            rosterEnabled: parentSub.rosterEnabled,
            recruitmentEnabled: parentSub.recruitmentEnabled,
            communityEnabled: parentSub.communityEnabled
          });
        }
      } catch (subError) {
        console.error('Failed to inherit subscription:', subError);
      }
    }

    // Sync business info and brand on creation
    try {
      const { OrgBrand, OrgBusinessInfo } = require('../models');
      await OrgBrand.create({ displayName: name, active: true, orgAccountId: org.id });
      await OrgBusinessInfo.create({
        addressLine1: address || null,
        active: true,
        orgAccountId: org.id
      });
    } catch (e) {
      console.error('Failed to sync business info on add-organization:', e);
    }

    // Create User record for the CREATOR (Staff or Admin)
    const creatorUser = await User.create({
      role: 'admin',
      orgAccountId: org.id,
      phone: String(normalizedPhone),
      passwordHash: existingUser.passwordHash,
      active: true
    });

    console.log('Creator User created:', creatorUser.id);

    // Create StaffProfile for the creator
    await StaffProfile.create({
      userId: creatorUser.id,
      orgAccountId: org.id,
      name: profile?.name || 'Admin',
      email: businessEmail || null
    });

    // If creator is NOT the owner (staff creating for parent admin), create user for owner too
    if (ownerPhone !== String(normalizedPhone)) {
      try {
        const ownerUser = await User.create({
          role: 'admin',
          orgAccountId: org.id,
          phone: ownerPhone,
          passwordHash: parentAdminUser?.passwordHash || existingUser.passwordHash,
          active: true
        });

        // Create a basic profile for the owner
        const ownerProfileSource = await StaffProfile.findOne({ where: { phone: ownerPhone } });
        await StaffProfile.create({
          userId: ownerUser.id,
          orgAccountId: org.id,
          name: ownerProfileSource?.name || 'Parent Admin',
          phone: ownerPhone,
          email: businessEmail || null
        });
        console.log('Owner User created and linked:', ownerUser.id);
      } catch (ownerError) {
        console.error('Failed to create user for owner during inheritance:', ownerError);
      }
    }

    // NEW: Link this organization to the parent admin(s)
    try {
      console.log('Linking new org to parent admins. Staff phone:', normalizedPhone);
      // Find organizations where this user is currently a staff member
      const staffMemberships = await User.findAll({
        where: {
          [require('sequelize').Op.or]: [
            { phone: String(phone) },
            { phone: String(normalizedPhone) }
          ],
          role: 'staff'
        },
        attributes: ['orgAccountId']
      });

      const parentOrgIds = staffMemberships.map(m => m.orgAccountId).filter(id => id !== null);
      console.log('Found staff memberships in orgs:', parentOrgIds);

      if (parentOrgIds.length > 0) {
        // Find the admin phones for these organizations
        const admins = await User.findAll({
          where: { orgAccountId: parentOrgIds, role: 'admin' },
          attributes: ['phone', 'passwordHash']
        });

        console.log('Found parent admins:', admins.map(a => a.phone));

        const uniqueAdminPhones = [];
        const seenPhones = new Set([String(phone), String(normalizedPhone)]); // Don't re-add the staff themselves

        for (const admin of admins) {
          const adminPhone = String(admin.phone);
          if (!seenPhones.has(adminPhone)) {
            uniqueAdminPhones.push(admin);
            seenPhones.add(adminPhone);
          }
        }

        console.log('Unique parent admin phones to link:', uniqueAdminPhones.map(a => a.phone));

        // Create admin user records in the new org for these parent admins
        for (const admin of uniqueAdminPhones) {
          const adminUserRecord = await User.create({
            role: 'admin',
            orgAccountId: org.id,
            phone: admin.phone,
            passwordHash: admin.passwordHash,
            active: true
          });

          // Also create a basic staff profile so their name shows up
          const adminProfile = await StaffProfile.findOne({ where: { phone: admin.phone } });
          await StaffProfile.create({
            userId: adminUserRecord.id,
            orgAccountId: org.id,
            name: adminProfile?.name || 'Parent Admin',
            phone: admin.phone
          });

          console.log(`Successfully linked new org ${org.id} to parent admin ${admin.phone}`);
        }
      } else {
        console.log('No parent staff memberships found to link.');
      }
    } catch (err) {
      console.error('Failed to link new org to parent admins:', err);
    }

    // Clone subscription from the VERY FIRST organization (Master/Parent)
    try {
      // Find the oldest admin account for this phone
      const firstAdmin = await User.findOne({
        where: {
          [require('sequelize').Op.or]: [
            { phone: String(phone) },
            { phone: String(normalizedPhone) }
          ],
          role: 'admin'
        },
        order: [['id', 'ASC']]
      });

      let templateSub = null;
      if (firstAdmin) {
        console.log('Found firstAdmin for cloning:', firstAdmin.id, 'Org:', firstAdmin.orgAccountId);
        templateSub = await Subscription.findOne({
          where: { orgAccountId: firstAdmin.orgAccountId },
          order: [['endAt', 'DESC']]
        });
      }

      const yesterday = new Date();
      yesterday.setDate(yesterday.getDate() - 1);

      const thirtyDaysLater = new Date();
      thirtyDaysLater.setDate(thirtyDaysLater.getDate() + 30);

      if (templateSub) {
        console.log('Cloning from template subscription:', templateSub.id);
        const finalEndAt = templateSub.endAt && new Date(templateSub.endAt) > thirtyDaysLater
          ? templateSub.endAt
          : thirtyDaysLater;

        await Subscription.create({
          orgAccountId: org.id,
          planId: templateSub.planId,
          startAt: yesterday,
          endAt: finalEndAt,
          status: 'ACTIVE',
          staffLimit: templateSub.staffLimit || 10,
          maxGeolocationStaff: templateSub.maxGeolocationStaff,
          salesEnabled: templateSub.salesEnabled,
          geolocationEnabled: templateSub.geolocationEnabled,
          expenseEnabled: templateSub.expenseEnabled,
          payrollEnabled: templateSub.payrollEnabled,
          performanceEnabled: templateSub.performanceEnabled,
          aiReportsEnabled: templateSub.aiReportsEnabled,
          aiAssistantEnabled: templateSub.aiAssistantEnabled,
          taskManagementEnabled: templateSub.taskManagementEnabled,
          rosterEnabled: templateSub.rosterEnabled,
          recruitmentEnabled: templateSub.recruitmentEnabled,
          communityEnabled: templateSub.communityEnabled
        });
      } else {
        console.log('No template sub found, using fallback trial plan');
        const trialPlan = await Plan.findOne({ where: { active: true }, order: [['price', 'ASC']] });
        const end = new Date();
        end.setDate(end.getDate() + 30);

        await Subscription.create({
          orgAccountId: org.id,
          planId: trialPlan ? trialPlan.id : 1,
          startAt: yesterday,
          endAt: end,
          status: 'ACTIVE',
          staffLimit: 10,
          salesEnabled: true,
          payrollEnabled: true,
          expenseEnabled: true
        });
      }
      console.log('Subscription created successfully for Org:', org.id);
    } catch (subErr) {
      console.error('Subscription cloning failed:', subErr);
    }

    // Return updated list of organizations
    const allUsers = await User.findAll({
      where: {
        [require('sequelize').Op.or]: [
          { phone: String(phone) },
          { phone: String(normalizedPhone) }
        ]
      },
      include: [{ model: OrgAccount, as: 'orgAccount' }],
      order: [['id', 'ASC']]
    });

    const { organizations: updatedOrgs, canCreateOrg: updatedCanCreate } = await buildOrganizationsForUsers(allUsers);

    logAudit({
      req,
      action: 'ORGANIZATION_CREATE',
      remarks: `Organization "${name}" created successfully. Creator: ${decoded.phone}.`,
      overrides: {
        userId: creatorUser.id,
        orgAccountId: org.id,
        userPhone: normalizedPhone,
        performedBy: profile?.name || `User (${normalizedPhone})`
      }
    });

    return res.json({
      success: true,
      organizations: updatedOrgs,
      canCreateOrg: updatedCanCreate
    });

  } catch (e) {
    console.error('Add organization failed:', e);
    return res.status(500).json({
      success: false,
      message: 'Failed to add organization',
      error: e.message,
      validationErrors: e.errors ? e.errors.map(err => ({ field: err.path, message: err.message })) : null
    });
  }
});

router.post('/login', authLimiter, async (req, res) => {
  try {
    const { phone, password } = req.body || {};

    if (!phone || !password) {
      return res.status(400).json({ success: false, message: 'phone and password required' });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: 'phone and password required' });
    }

    let allUsers;
    try {
      allUsers = await User.findAll({
        where: { phone: String(normalizedPhone) },
        include: [{ model: OrgAccount, as: 'orgAccount' }]
      });
    } catch (includeErr) {
      console.error('[login] org include failed, retrying without org:', includeErr.message);
      allUsers = await User.findAll({ where: { phone: String(normalizedPhone) } });
    }

    const lockoutStatus = checkPhoneLockout(allUsers);
    if (lockoutStatus.locked) {
      return res.status(423).json({
        success: false,
        message: `Too many failed attempts. Account is temporarily locked. Try again in ${lockoutStatus.remainingMinutes} minutes.`
      });
    }

    let user = null;
    for (const candidate of allUsers) {
      if (candidate.active === false) continue;
      const ok = await verifyPassword(password, candidate.passwordHash);
      if (ok) {
        user = candidate;
        break;
      }
    }
    if (!user) {
      await recordFailedAttempt(allUsers);
      const msg = (!allUsers || allUsers.length === 0)
        ? 'Invalid phone number or user not registered'
        : 'Incorrect password. Please try again.';
      return res.status(401).json({ success: false, message: msg });
    }

    // Success: clear failed attempts
    await recordSuccessfulAttempt(allUsers);

    // Subscription/Org enforcement on password login for non-superadmin/partner
    if (user.role !== 'superadmin' && user.role !== 'channel_partner') {
      try {
        const { OrgAccount, Subscription, Plan } = require('../models');
        const org = await OrgAccount.findByPk(user.orgAccountId);
        if (!org || org.status !== 'ACTIVE') {
          return res.status(403).json({ success: false, message: 'Organization disabled' });
        }
        const now = new Date();
        const sub = await Subscription.findOne({
          where: { orgAccountId: org.id, status: 'ACTIVE' },
          order: [['endAt', 'DESC']],
          include: [{ model: Plan, as: 'plan' }],
        });
        if (!sub || new Date(sub.endAt) < now) {
          return res.status(402).json({ success: false, message: 'your Plan Expired pls renew' });
        }
      } catch (_) { }
    }

    const profile = await StaffProfile.findOne({ where: { userId: user.id } });
    const name = profile?.name || null;
    const staffId = profile?.staffId || null;

    const secret = getJwtSecret();

    const isMobile = req.headers['x-app-platform'] === 'mobile-apk' || req.headers['x-app-platform'] === 'admin-apk';

    if (!isMobile) {
      const orgMap = new Map();
      for (const u of allUsers) {
        if (!u.orgAccountId) continue;

        if (u.role === 'staff') {
          let hasSidebarAccess = false;
          try {
            const { StaffBadge, Badge } = require('../models');
            const badgeCount = await StaffBadge.count({
              where: { userId: u.id, orgAccountId: u.orgAccountId, isActive: true },
              include: [{ model: Badge, as: 'badge', where: { isActive: true }, required: true }]
            });
            hasSidebarAccess = badgeCount > 0;
          } catch (_) {}

          const baseName = u.orgAccount?.name || `Organization ${u.orgAccountId}`;

          // If staff has sidebar permissions, provide Admin Management Portal card
          if (hasSidebarAccess) {
            const adminKey = `admin-${u.orgAccountId}`;
            if (!orgMap.has(adminKey)) {
              orgMap.set(adminKey, {
                id: u.orgAccountId,
                orgAccountId: u.orgAccountId,
                name: `${baseName} (Management Portal)`,
                role: 'staff',
                portal: 'admin',
                isStaffPortal: false,
                hasSidebarAccess: true
              });
            }
          }

          // Always provide Staff Portal card for staff
          const staffKey = `staff-${u.orgAccountId}`;
          if (!orgMap.has(staffKey)) {
            orgMap.set(staffKey, {
              id: `staff-${u.orgAccountId}`,
              orgAccountId: u.orgAccountId,
              name: `${baseName} (Staff Portal)`,
              role: 'staff',
              portal: 'staff',
              isStaffPortal: true,
              hasSidebarAccess
            });
          }
        } else {
          const key = `${u.orgAccountId}-${u.role}`;
          if (!orgMap.has(key)) {
            orgMap.set(key, {
              id: u.orgAccountId,
              orgAccountId: u.orgAccountId,
              name: u.orgAccount?.name || `Organization ${u.orgAccountId}`,
              role: u.role,
              portal: 'admin',
              isStaffPortal: false
            });
          }
        }
      }

      const selectableOrgs = Array.from(orgMap.values());
      const others = allUsers.filter(u => {
        let perms = u.permissions;
        if (typeof perms === 'string') {
          try { perms = JSON.parse(perms); } catch (e) { }
        }
        return !u.orgAccountId || (perms && perms.superadmin_access === true);
      }).map(u => {
        let perms = u.permissions;
        if (typeof perms === 'string') {
          try { perms = JSON.parse(perms); } catch (e) { }
        }
        const isSuper = u.role === 'superadmin' || (perms && perms.superadmin_access === true);
        const isPartner = u.role === 'channel_partner';
        return {
          id: isSuper ? `superadmin-${u.id}` : (isPartner ? `partner-${u.id}` : (u.orgAccountId ? u.orgAccountId : `panel-${u.id}`)),
          name: isSuper ? 'Super Admin Permissions' : (isPartner ? 'Channel Partner Panel' : `Panel (${u.role})`),
          role: u.role,
          isSuperadminPanel: isSuper
        };
      });

      const tempToken = jwt.sign(
        { phone: user.phone },
        secret,
        { expiresIn: '1h' }
      );

      return res.json({
        success: true,
        requireSelection: true,
        token: tempToken,
        organizations: [...selectableOrgs, ...others],
        canCreateOrg: allUsers.some(u => u.role === 'admin')
      });
    }

    return sendAuthResponse(user, req, res);
  } catch (e) {
    console.error('[login] EXCEPTION:', e.message, e.stack?.split('\n')[1]);
    return res.status(500).json({ success: false, message: 'Login failed' });
  }
});

router.post('/reset-password', authLimiter, async (req, res) => {
  try {
    const { phone, email, code, newPassword, password } = req.body || {};
    const nextPassword = newPassword || password;
    const inputEmail = email || (phone && String(phone).includes('@') ? String(phone).trim() : null);

    if ((!phone && !inputEmail) || !code || !nextPassword) {
      return res.status(400).json({ success: false, message: 'Email or phone, code and newPassword required' });
    }

    const passwordError = validateNewPassword(nextPassword);
    if (passwordError) {
      return res.status(400).json({ success: false, message: passwordError });
    }

    // Email-based password reset
    if (inputEmail) {
      const normalizedEmail = String(inputEmail).trim().toLowerCase();
      const normalizedPhone = phone && !String(phone).includes('@') ? normalizePhone(phone) : null;

      let user = null;
      if (normalizedPhone) {
        const phoneUsers = await User.findAll({
          where: { phone: String(normalizedPhone) },
          include: [
            { model: StaffProfile, as: 'profile' },
            { model: OrgAccount, as: 'orgAccount' }
          ]
        });

        const matchingUser = (phoneUsers || []).find(u => {
          const profEmail = String(u.profile?.email || '').trim().toLowerCase();
          const orgEmail = String(u.orgAccount?.businessEmail || '').trim().toLowerCase();
          return profEmail === normalizedEmail || orgEmail === normalizedEmail;
        });

        if (!matchingUser) {
          return res.status(400).json({
            success: false,
            message: `The email "${normalizedEmail}" is not associated with phone number ${normalizedPhone}.`
          });
        }
        user = matchingUser;
      } else {
        const profile = await StaffProfile.findOne({
          where: { email: normalizedEmail },
          include: [{ model: User, as: 'user' }]
        });
        if (profile && profile.user) {
          user = profile.user;
        }
        if (!user) {
          const org = await OrgAccount.findOne({ where: { businessEmail: normalizedEmail } });
          if (org) {
            user = await User.findOne({ where: { orgAccountId: org.id, role: 'admin' } });
          }
        }
      }

      if (!user) {
        return res.status(404).json({ success: false, message: 'No account found for this email address' });
      }

      const otpOk = await consumeOtp(normalizedEmail, String(code));
      if (!otpOk) {
        return res.status(400).json({ success: false, message: 'Invalid or expired OTP' });
      }

      const passwordHash = await hashPassword(nextPassword);
      await user.update({
        passwordHash,
        failedLoginAttempts: 0,
        lockoutUntil: null,
      });

      // Update accounts under the same phone ONLY if they share the SAME email
      if (user.phone) {
        const samePhoneUsers = await User.findAll({
          where: { phone: user.phone },
          include: [
            { model: StaffProfile, as: 'profile' },
            { model: OrgAccount, as: 'orgAccount' }
          ]
        });
        for (const spUser of samePhoneUsers) {
          if (spUser.id === user.id) continue;
          const profEmail = String(spUser.profile?.email || '').trim().toLowerCase();
          const orgEmail = String(spUser.orgAccount?.businessEmail || '').trim().toLowerCase();
          if (profEmail === normalizedEmail || orgEmail === normalizedEmail) {
            await spUser.update({ passwordHash, failedLoginAttempts: 0, lockoutUntil: null });
          }
        }
      }

      logAudit({
        req,
        action: 'PASSWORD_RESET',
        remarks: `Password reset via Email OTP for email ${normalizedEmail}.`,
        overrides: { userId: user.id, orgAccountId: user.orgAccountId }
      });

      return res.json({ success: true, message: 'Password updated. Please log in with your new password.' });
    }

    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ success: false, message: 'phone, code and newPassword required' });
    }

    const allUsers = await User.findAll({ where: { phone: String(normalizedPhone) } });
    if (!allUsers.length) {
      return res.status(404).json({ success: false, message: 'No account found for this phone number' });
    }

    const lockoutStatus = checkPhoneLockout(allUsers);
    if (lockoutStatus.locked) {
      return res.status(423).json({
        success: false,
        message: `Too many failed attempts. Account is temporarily locked. Try again in ${lockoutStatus.remainingMinutes} minutes.`
      });
    }

    const otpOk = await consumeOtp(normalizedPhone, String(code));
    if (!otpOk) {
      await recordFailedAttempt(allUsers);
      return res.status(400).json({ success: false, message: 'Invalid or expired OTP' });
    }

    const passwordHash = await hashPassword(nextPassword);
    await updatePasswordForPhone(normalizedPhone, passwordHash);
    await recordSuccessfulAttempt(allUsers);

    logAudit({
      req,
      action: 'PASSWORD_RESET',
      remarks: `Password reset via OTP for phone ${normalizedPhone}.`,
      overrides: { userPhone: normalizedPhone, userId: allUsers[0].id, orgAccountId: allUsers[0].orgAccountId }
    });

    return res.json({ success: true, message: 'Password updated. Please log in with your new password.' });
  } catch (e) {
    console.error('[reset-password] EXCEPTION:', e.message);
    return res.status(500).json({ success: false, message: 'Failed to reset password' });
  }
});

router.post('/impersonate/exchange', async (req, res) => {
  try {
    const { code } = req.body || {};
    const payload = consumeImpersonationCode(code);
    if (!payload) {
      return res.status(400).json({ success: false, message: 'Invalid or expired impersonation code' });
    }
    return res.json({ success: true, ...payload });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Impersonation exchange failed' });
  }
});

// Public: signup a new Admin for a new OrgAccount (pending activation by Super Admin)
router.post('/signup-admin', authLimiter, async (req, res) => {
  try {
    const {
      phone, name, businessName, password, businessEmail, state, city,
      channelPartnerId, roleDescription, employeeCount,
      contactPersonName, address, birthDate, anniversaryDate, gstNumber
    } = req.body || {};
    if (!phone || !name || !businessName) {
      return res.status(400).json({ success: false, message: 'phone, name, businessName required' });
    }
    if (!password || String(password).length < 8) {
      return res.status(400).json({ success: false, message: 'Password must be at least 8 characters' });
    }

    const normalizedPhone = normalizePhone(phone);

    // Note: We allow multiple ADMINS or STAFF with the same phone for DIFFERENT organizations.
    // The selection screen during login handles account disambiguation.

    // Note: We allow multiple ADMINS with same phone for DIFFERENT organizations.
    // We will check if an admin already exists for THIS specific signup attempt (though signup creates a new org)
    // Actually, we just need to ensure we don't block the signup if an admin exists for another org.

    await validateChannelPartnerMapping({ phone: normalizedPhone, channelPartnerId });

    const org = await OrgAccount.create({
      name: String(businessName),
      phone: String(normalizedPhone),
      status: 'DISABLED',
      businessEmail: businessEmail || null,
      state: state || null,
      city: city || null,
      channelPartnerId: channelPartnerId || null,
      roleDescription: roleDescription || null,
      employeeCount: employeeCount || null,
      contactPersonName: contactPersonName || null,
      address: address || null,
      birthDate: birthDate || null,
      anniversaryDate: anniversaryDate || null,
      gstNumber: gstNumber || null,
    });

    // Sync business info and brand on signup
    try {
      const { OrgBrand, OrgBusinessInfo } = require('../models');
      await OrgBrand.create({ displayName: String(businessName), active: true, orgAccountId: org.id });
      await OrgBusinessInfo.create({
        state: state || null,
        city: city || null,
        addressLine1: address || null,
        active: true,
        orgAccountId: org.id
      });
    } catch (e) {
      console.error('Failed to sync business info on signup-admin:', e);
    }

    const hash = await hashPassword(password);
    const admin = await User.create({ role: 'admin', orgAccountId: org.id, phone: String(normalizedPhone), passwordHash: hash, active: true });
    try { await StaffProfile.create({ userId: admin.id, orgAccountId: org.id, name: String(name), email: businessEmail || null }); } catch (_) { }

    // Send admin signup review email to business email
    if (businessEmail) {
      try {
        const { sendAdminSignupReviewEmail } = require('../services/emailService');
        await sendAdminSignupReviewEmail(businessEmail, name);
      } catch (emailError) {
        console.error('Failed to send admin signup review email:', emailError);
      }
    }

    return res.json({ success: true, orgAccountId: org.id, userId: admin.id });
  } catch (e) {
    if (e?.statusCode) {
      return res.status(e.statusCode).json({ success: false, message: e.message || 'Validation failed' });
    }
    return res.status(500).json({ success: false, message: 'Signup failed' });
  }
});

// Web refresh endpoint
router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.cookies;
    if (!refreshToken) {
      return res.status(401).json({ success: false, message: 'Refresh token missing' });
    }

    const tokenRecord = await RefreshToken.findOne({ where: { token: refreshToken } });
    if (!tokenRecord) {
      return res.status(401).json({ success: false, message: 'Invalid refresh token' });
    }

    if (new Date() > new Date(tokenRecord.expiresAt)) {
      await tokenRecord.destroy();
      return res.status(401).json({ success: false, message: 'Refresh token expired' });
    }

    const user = await User.findByPk(tokenRecord.userId);
    if (!user || !user.active) {
      await tokenRecord.destroy();
      return res.status(401).json({ success: false, message: 'User inactive or not found' });
    }

    // Read current context from request body
    const { isSuperadminPanel, orgAccountId } = req.body || {};

    let perms = user.permissions;
    if (typeof perms === 'string') {
      try { perms = JSON.parse(perms); } catch (_) {}
    }
    const hasSuperAccess = user.role === 'superadmin' || (perms && perms.superadmin_access === true);
    const isCP = user.role === 'channel_partner';

    let resolvedIsSuperadminPanel = false;
    let resolvedOrgAccountId = user.orgAccountId;

    if (hasSuperAccess) {
      // Superadmins can choose to be in Superadmin Panel or in a specific org context
      const isOrgSelected = orgAccountId !== undefined && orgAccountId !== null && orgAccountId !== '' && String(orgAccountId) !== 'null';
      if (!isOrgSelected) {
        resolvedIsSuperadminPanel = true;
        resolvedOrgAccountId = null;
      } else {
        resolvedIsSuperadminPanel = false;
        resolvedOrgAccountId = orgAccountId;
      }
    } else if (isCP) {
      // Channel partners are not in superadmin panel, but can specify organization
      resolvedIsSuperadminPanel = false;
      resolvedOrgAccountId = orgAccountId !== undefined ? orgAccountId : user.orgAccountId;
    } else {
      // Regular users are locked to their DB orgAccountId and are not superadmin
      resolvedIsSuperadminPanel = false;
      resolvedOrgAccountId = user.orgAccountId;
    }

    // Token Rotation
    const secret = getJwtSecret();
    const profile = await StaffProfile.findOne({ where: { userId: user.id } });
    const name = profile?.name || null;
    const staffId = profile?.staffId || null;

    const newAccessToken = jwt.sign(
      {
        id: user.id,
        role: user.role,
        phone: user.phone,
        name,
        staffId,
        orgAccountId: resolvedOrgAccountId,
        channelPartnerId: user.channelPartnerId,
        isSuperadminPanel: resolvedIsSuperadminPanel,
        permissions: user.permissions
      },
      secret,
      { expiresIn: '15m' }
    );

    const newRefreshToken = crypto.randomBytes(40).toString('hex');

    // Capture session metadata
    const ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;
    const deviceFingerprint = req.headers['x-device-fingerprint'] || null;

    await tokenRecord.destroy();
    await RefreshToken.create({
      token: newRefreshToken,
      userId: user.id,
      expiresAt: getRefreshTokenExpiresAt(),
      ipAddress,
      userAgent,
      deviceFingerprint,
      lastActivityAt: new Date()
    });

    res.cookie('refreshToken', newRefreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: REFRESH_TOKEN_MS
    });

    return res.json({
      success: true,
      token: newAccessToken
    });
  } catch (error) {
    console.error('Web token refresh failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to refresh token' });
  }
});

// Mobile refresh endpoint
router.post('/refresh-mobile', async (req, res) => {
  try {
    const { refreshToken, isSuperadminPanel, orgAccountId } = req.body;
    if (!refreshToken) {
      return res.status(401).json({ success: false, message: 'Refresh token missing' });
    }

    const tokenRecord = await RefreshToken.findOne({ where: { token: refreshToken } });
    if (!tokenRecord) {
      return res.status(401).json({ success: false, message: 'Invalid refresh token' });
    }

    if (new Date() > new Date(tokenRecord.expiresAt)) {
      await tokenRecord.destroy();
      return res.status(401).json({ success: false, message: 'Refresh token expired' });
    }

    const user = await User.findByPk(tokenRecord.userId);
    if (!user || !user.active) {
      await tokenRecord.destroy();
      return res.status(401).json({ success: false, message: 'User inactive or not found' });
    }

    let perms = user.permissions;
    if (typeof perms === 'string') {
      try { perms = JSON.parse(perms); } catch (_) {}
    }
    const hasSuperAccess = user.role === 'superadmin' || (perms && perms.superadmin_access === true);
    const isCP = user.role === 'channel_partner';

    let resolvedIsSuperadminPanel = false;
    let resolvedOrgAccountId = user.orgAccountId;

    if (hasSuperAccess) {
      // Superadmins can choose to be in Superadmin Panel or in a specific org context
      const isOrgSelected = orgAccountId !== undefined && orgAccountId !== null && orgAccountId !== '' && String(orgAccountId) !== 'null';
      if (!isOrgSelected) {
        resolvedIsSuperadminPanel = true;
        resolvedOrgAccountId = null;
      } else {
        resolvedIsSuperadminPanel = false;
        resolvedOrgAccountId = orgAccountId;
      }
    } else if (isCP) {
      // Channel partners are not in superadmin panel, but can specify organization
      resolvedIsSuperadminPanel = false;
      resolvedOrgAccountId = orgAccountId !== undefined ? orgAccountId : user.orgAccountId;
    } else {
      // Regular users are locked to their DB orgAccountId and are not superadmin
      resolvedIsSuperadminPanel = false;
      resolvedOrgAccountId = user.orgAccountId;
    }

    // Token Rotation
    const secret = getJwtSecret();
    const profile = await StaffProfile.findOne({ where: { userId: user.id } });
    const name = profile?.name || null;
    const staffId = profile?.staffId || null;

    const newAccessToken = jwt.sign(
      {
        id: user.id,
        role: user.role,
        phone: user.phone,
        name,
        staffId,
        orgAccountId: resolvedOrgAccountId,
        channelPartnerId: user.channelPartnerId,
        isSuperadminPanel: resolvedIsSuperadminPanel,
        permissions: user.permissions
      },
      secret,
      { expiresIn: '15m' }
    );

    const newRefreshToken = crypto.randomBytes(40).toString('hex');
    const expiresAt = getRefreshTokenExpiresAt();

    // Capture session metadata
    const ipAddress = req.headers['x-forwarded-for'] || req.socket.remoteAddress || null;
    const userAgent = req.headers['user-agent'] || null;
    const deviceFingerprint = req.headers['x-device-fingerprint'] || null;

    // Swap tokens in DB
    await tokenRecord.destroy();
    await RefreshToken.create({
      token: newRefreshToken,
      userId: user.id,
      expiresAt,
      ipAddress,
      userAgent,
      deviceFingerprint,
      lastActivityAt: new Date()
    });

    return res.json({
      success: true,
      token: newAccessToken,
      refreshToken: newRefreshToken
    });
  } catch (error) {
    console.error('Mobile token refresh failed:', error);
    return res.status(500).json({ success: false, message: 'Failed to refresh token' });
  }
});

// Web logout endpoint
router.post('/logout', async (req, res) => {
  try {
    const { refreshToken } = req.cookies;
    let userId = null;
    let orgAccountId = null;
    let userPhone = null;
    let performedBy = null;

    if (refreshToken) {
      const tokenDoc = await RefreshToken.findOne({
        where: { token: refreshToken },
        include: [{ model: User, as: 'user' }]
      });
      if (tokenDoc && tokenDoc.user) {
        userId = tokenDoc.user.id;
        orgAccountId = tokenDoc.user.orgAccountId;
        userPhone = tokenDoc.user.phone;
        performedBy = tokenDoc.user.name || `User (${tokenDoc.user.phone})`;

        logAudit({
          req,
          action: 'LOGOUT_SUCCESS',
          remarks: `User logged out successfully from Web.`,
          details: {
            platform: 'web'
          },
          overrides: {
            userId,
            orgAccountId,
            userPhone,
            performedBy
          }
        });
      }
      await RefreshToken.destroy({ where: { token: refreshToken } });
    }
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax'
    });
    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
});

// Mobile logout endpoint
router.post('/logout-mobile', async (req, res) => {
  try {
    const { refreshToken, latitude, longitude, address, accuracy } = req.body || {};
    let userId = null;
    let orgAccountId = null;
    let userPhone = null;
    let performedBy = null;

    if (refreshToken) {
      const tokenDoc = await RefreshToken.findOne({
        where: { token: refreshToken },
        include: [{ model: User, as: 'user' }]
      });
      if (tokenDoc && tokenDoc.user) {
        userId = tokenDoc.user.id;
        orgAccountId = tokenDoc.user.orgAccountId;
        userPhone = tokenDoc.user.phone;
        performedBy = tokenDoc.user.name || `User (${tokenDoc.user.phone})`;

        const lat = Number(latitude);
        const lng = Number(longitude);
        const hasLocation = Number.isFinite(lat) && Number.isFinite(lng);
        if (hasLocation) {
          await LocationPing.create({
            userId: tokenDoc.user.id,
            latitude: lat,
            longitude: lng,
            accuracyMeters: accuracy ? Number(accuracy) : null,
            address: address || null,
            source: 'logout'
          }).catch(err => console.error('[logout-mobile] LocationPing creation failed:', err));
        }

        logAudit({
          req,
          action: 'LOGOUT_SUCCESS',
          remarks: `User logged out successfully from Mobile APK.`,
          details: {
            platform: req.headers['x-app-platform'] || 'mobile-apk',
            latitude: hasLocation ? lat : null,
            longitude: hasLocation ? lng : null,
            address: address || null,
            accuracy: accuracy || null
          },
          overrides: {
            userId,
            orgAccountId,
            userPhone,
            performedBy
          }
        });
      }
      await RefreshToken.destroy({ where: { token: refreshToken } });
    }
    return res.json({ success: true, message: 'Logged out successfully' });
  } catch (error) {
    return res.status(500).json({ success: false, message: 'Logout failed' });
  }
});


// --- Authenticated Change Password Endpoint (Employee, Admin, Superadmin) ---
router.post('/change-password', authRequired, async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthenticated' });
    }

    const { newPassword, confirmPassword } = req.body || {};

    if (!newPassword) {
      return res.status(400).json({ success: false, message: 'New password is required' });
    }
    if (newPassword.length < 6) {
      return res.status(400).json({ success: false, message: 'New password must be at least 6 characters' });
    }
    if (newPassword !== confirmPassword) {
      return res.status(400).json({ success: false, message: 'New password and confirm password do not match' });
    }

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    const hashedPassword = await hashPassword(newPassword);
    await user.update({ passwordHash: hashedPassword });

    const normalizedPhone = String(user.phone || '').replace(/[^0-9]/g, '').slice(-10) || user.phone;
    if (user.phone) {
      await User.update(
        { passwordHash: hashedPassword, failedLoginAttempts: 0, lockoutUntil: null },
        { where: { phone: String(user.phone) } }
      ).catch(() => {});
    }
    if (normalizedPhone && String(normalizedPhone) !== String(user.phone)) {
      await User.update(
        { passwordHash: hashedPassword, failedLoginAttempts: 0, lockoutUntil: null },
        { where: { phone: String(normalizedPhone) } }
      ).catch(() => {});
    }

    try {
      logAudit({
        req,
        action: 'PASSWORD_CHANGE_SUCCESS',
        remarks: `User ${user.phone || user.id} changed their password successfully.`,
        overrides: {
          userId: user.id,
          orgAccountId: user.orgAccountId,
          userPhone: user.phone,
          performedBy: user.id
        }
      });
    } catch (_) {}

    return res.json({
      success: true,
      message: 'Password changed successfully'
    });
  } catch (error) {
    console.error('[change-password] Error:', error);
    return res.status(500).json({ success: false, message: 'Failed to change password. Please try again.' });
  }
});

module.exports = router;
