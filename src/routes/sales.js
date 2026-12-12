const express = require('express');
const { Op } = require('sequelize');
const { authRequired } = require('../middleware/auth');
const { tenantEnforce } = require('../middleware/tenant');
const { upload } = require('../upload');

const { sequelize } = require('../sequelize');

const {
  SalesVisit,
  SalesVisitAttachment,
  AppSetting,
  Client,
  AssignedJob,
  SalesTarget,
  Order,
  OrderItem,
  IncentiveTarget,
  OtpVerify,
  OrderProduct,
  StaffOrderProduct,
  OrgAccount,
  User,
  ClientAssignment,
  StaffProfile,
  Role,
  Permission,
  Badge,
  BadgePermission,
} = require('../models');

const router = express.Router();
const { extractDealersFromClient } = require('../utils/salesClientHelper');

function serializeJobWithClientDealers(row) {
  if (!row) return row;
  const obj = typeof row.toJSON === 'function' ? row.toJSON() : { ...row };
  if (obj.client) {
    obj.client = { ...obj.client, dealers: extractDealersFromClient(obj.client) };
  }
  return obj;
}


async function sendSmsViaGateway({ phoneE164, code, text }) {
  try {
    const API_URL = process.env.SMS_API_URL || 'http://182.18.162.128/api/mt/SendSMS';
    const APIKEY = process.env.SMS_APIKEY || '';
    const SENDERID = process.env.SMS_SENDERID || 'VETANS';
    const ROUTE = process.env.SMS_ROUTE || '08';
    const CHANNEL = 'Trans';
    const DCS = '0';
    const FLASH = '0';

    if (!APIKEY) return { ok: false, reason: 'missing_apikey' };

    const msgText = text || `Dear customer, the one time password to reset your password is ${code}. This OTP will expire in 5 minutes. Thinktech Software company`;

    const url = new URL(API_URL);
    url.searchParams.set('APIKEY', APIKEY);
    url.searchParams.set('senderid', SENDERID);
    url.searchParams.set('channel', CHANNEL);
    url.searchParams.set('DCS', DCS);
    url.searchParams.set('flashsms', FLASH);
    url.searchParams.set('number', phoneE164);
    url.searchParams.set('text', msgText);
    url.searchParams.set('route', ROUTE);

    const resp = await fetch(url.toString());
    return { ok: resp.ok };
  } catch (e) {
    console.error('sendSmsViaGateway error:', e);
    return { ok: false, error: String(e) };
  }
}


function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (d) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

async function resolveJobCoordinates(job) {
  if (job.clientLat !== null && job.clientLat !== undefined && Number.isFinite(Number(job.clientLat)) &&
      job.clientLng !== null && job.clientLng !== undefined && Number.isFinite(Number(job.clientLng))) {
    return { lat: Number(job.clientLat), lng: Number(job.clientLng) };
  }
  const address = job.clientAddress || job.client?.location;
  if (!address) return null;
  try {
    const GOOGLE_MAPS_API_KEY = 'AIzaSyBukqAGI9NioKWUOgzVs0vXrBOg9DnbwLo';
    const url = 'https://maps.googleapis.com/maps/api/geocode/json?address=' + encodeURIComponent(String(address).trim()) + '&key=' + GOOGLE_MAPS_API_KEY;
    const resp = await fetch(url);
    const data = await resp.json();
    const loc = data?.results?.[0]?.geometry?.location;
    if (loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
      try {
        await job.update({ clientLat: loc.lat, clientLng: loc.lng });
      } catch (_) {}
      return { lat: loc.lat, lng: loc.lng };
    }
  } catch (e) {
    console.error('resolveJobCoordinates error:', e);
  }
  return null;
}

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/[^0-9]/g, '');
  if (!digits) return '';
  return digits.length > 10 ? digits.slice(-10) : digits;
}

// Google Places Autocomplete Proxy (bypasses CORS in mobile web/app)
router.get('/places-autocomplete', async (req, res) => {
  try {
    const input = req.query.input || '';
    if (!input || String(input).trim().length < 2) {
      return res.json({ success: true, predictions: [] });
    }
    const GOOGLE_MAPS_API_KEY = 'AIzaSyBukqAGI9NioKWUOgzVs0vXrBOg9DnbwLo';
    const url = `https://maps.googleapis.com/maps/api/place/autocomplete/json?input=${encodeURIComponent(String(input).trim())}&key=${GOOGLE_MAPS_API_KEY}`;
    const response = await fetch(url);
    const data = await response.json();
    return res.json({ success: true, status: data.status, predictions: data.predictions || [] });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

// Google Place Details Proxy
router.get('/place-details', async (req, res) => {
  try {
    const placeId = req.query.placeId || '';
    if (!placeId) return res.status(400).json({ success: false, message: 'placeId is required' });
    const GOOGLE_MAPS_API_KEY = 'AIzaSyBukqAGI9NioKWUOgzVs0vXrBOg9DnbwLo';
    const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${encodeURIComponent(String(placeId))}&fields=formatted_address,geometry&key=${GOOGLE_MAPS_API_KEY}`;
    const response = await fetch(url);
    const data = await response.json();
    return res.json({ success: true, status: data.status, result: data.result || null });
  } catch (e) {
    return res.status(500).json({ success: false, message: e.message });
  }
});

router.use(authRequired);
router.use(tenantEnforce);

// Global check for sales module access
router.use((req, res, next) => {
  let perms = req.user?.permissions;
  if (typeof perms === 'string') {
    try { perms = JSON.parse(perms); } catch (_) {}
  }
  const hasSuperAccess = req.user?.role === 'superadmin' || (perms && perms.superadmin_access === true);
  if (hasSuperAccess) {
    return next();
  }

  if (!req.subscriptionInfo?.salesEnabled) {
    return res.status(403).json({ success: false, message: 'Sales module is not enabled for your subscription' });
  }
  next();
});

// Get staff who have sales access permission (for admin visit & order creation)
router.get('/sales-staff', async (req, res) => {
  try {
    const orgAccountId = req.tenantOrgAccountId || req.user?.orgAccountId;
    if (!orgAccountId) return res.status(403).json({ success: false, message: 'No organization in context' });

    const allStaff = await User.findAll({
      where: { orgAccountId, role: 'staff', active: true },
      include: [
        { model: StaffProfile, as: 'profile', attributes: ['name', 'phone', 'department'] },
        {
          model: Role,
          as: 'roles',
          through: { attributes: [] },
          include: [{ model: Permission, as: 'permissions', through: { attributes: [] } }]
        },
        {
          model: Badge,
          as: 'badges',
          where: { isActive: true },
          required: false,
          through: { where: { isActive: true }, attributes: [] },
          include: [{ model: BadgePermission, as: 'permissions' }]
        }
      ],
      order: [[{ model: StaffProfile, as: 'profile' }, 'name', 'ASC']]
    });

    const salesStaff = allStaff.filter(u => {
      // 1. Role permissions
      const hasRoleSale = (u.roles || []).some(r =>
        (r.permissions || []).some(p => p.name === 'sales_access' || p.name === 'sales_tab')
      );
      // 2. Badge permissions
      const hasBadgeSale = (u.badges || []).some(b =>
        (b.permissions || []).some(p => p.permissionKey === 'sales_tab' || p.permissionKey === 'sales_access')
      );
      // 3. User direct permissions
      let perms = u.permissions;
      if (typeof perms === 'string') { try { perms = JSON.parse(perms); } catch (_) {} }
      const hasDirectPerm = perms && (perms.sales_access || perms.sales_tab || perms.sales);

      return hasRoleSale || hasBadgeSale || hasDirectPerm;
    });

    const list = salesStaff.map(u => ({
      id: u.id,
      name: u.profile?.name || u.phone || `Staff #${u.id}`,
      phone: u.phone || u.profile?.phone || '',
      department: u.profile?.department || ''
    }));

    return res.json({ success: true, staff: list });
  } catch (err) {
    console.error('Failed to get sales staff:', err);
    return res.status(500).json({ success: false, message: 'Failed to fetch sales staff' });
  }
});

// Order product options for the organization
router.get('/order-products', async (req, res) => {
  try {
    const orgId = req.tenantOrgAccountId || req.user?.orgAccountId || null;
    console.log('[DEBUG] /order-products orgId:', orgId);
    if (!orgId) return res.status(403).json({ success: false, message: 'No organization in context' });

    const products = await OrderProduct.findAll({
      where: {
        orgAccountId: orgId,
        isActive: true,
      },
      order: [['sortOrder', 'ASC'], ['id', 'DESC']],
    });
    console.log('[DEBUG] /order-products found count:', products.length);

    const data = products.map((p) => ({
      id: p.id,
      name: p.name,
      size: p.size,
      defaultQty: Number(p.defaultQty || 1),
      defaultPrice: Number(p.defaultPrice || 0),
    }));

    return res.json({ success: true, products: data });
  } catch (e) {
    console.error('Failed to load order products:', e);
    return res.status(500).json({ success: false, message: 'Failed to load order products' });
  }
});


// Send OTP to client for visit verification
router.post('/send-client-otp', async (req, res) => {
  try {
    const { phone } = req.body || {};

    if (!phone || !phone.trim()) {
      return res.status(400).json({ success: false, message: 'Phone number is required' });
    }

    // Clean phone number
    const normalizedPhone = normalizePhone(phone);
    if (normalizedPhone.length < 10) {
      return res.status(400).json({ success: false, message: 'Valid phone number is required' });
    }

    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000).toString();

    // Save OTP to database (reuse existing OTP table)
    await OtpVerify.create({
      phone: normalizedPhone,
      code: otp,
      lastSentAt: new Date(),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000), // 10 minutes expiry
    });

    console.log('Client OTP generated for phone:', normalizedPhone, 'OTP:', otp);

    // Send OTP via SMS API using the same function as staff login
    try {
      const smsText = `Dear customer, the one time password to reset your password is ${otp}. This OTP will expire in 5 minutes. Thinktech Software company`;
      const smsResult = await sendSmsViaGateway({ phoneE164: normalizedPhone, text: smsText });
      console.log('SMS result:', smsResult);
    } catch (smsError) {
      console.error('Failed to send SMS:', smsError);
      // Continue with OTP generation even if SMS fails
    }

    // Return response with OTP in development mode
    const includeOtp = process.env.OTP_INCLUDE_IN_RESPONSE === 'true';
    return res.json({
      success: true,
      message: 'OTP sent successfully',
      otp: includeOtp ? otp : undefined
    });
  } catch (e) {
    console.error('Send client OTP error:', e);
    return res.status(500).json({ success: false, message: 'Failed to send OTP' });
  }
});

// Submit a visit with optional attachments, geo and client verification
router.post('/visit', upload.single('clientSignature'), async (req, res) => {
  const t = await sequelize.transaction();
  try {
    console.log('Visit form submission received');
    console.log('Request body keys:', Object.keys(req.body || {}));
    console.log('File received:', req.file ? req.file.filename : 'No file');
    console.log('File details:', req.file);
    console.log('Content-Type:', req.get('Content-Type'));

    const {
      visitDate,
      salesPerson,
      visitType,
      clientName,
      phone,
      clientType,
      location,
      madeOrder,
      amount,
      clientOtp,
      checkInLat,
      checkInLng,
      checkInAltitude,
      checkInAddress,
      assignedJobId,
      staffUserId,
    } = req.body || {};

    const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
    let effectiveUserId = req.user.id;
    if (isAdmin && staffUserId) {
      const parsedStaffId = Number(staffUserId);
      if (Number.isFinite(parsedStaffId)) {
        effectiveUserId = parsedStaffId;
      }
    }

    
    // EMPLOYEE CAN ONLY SUBMIT THE FORM TO HIS ASSIGNED LOCATION
    // If submitting from an assigned job, enforce client location geofence
    if (assignedJobId) {
      const aid = Number(assignedJobId);
      if (Number.isFinite(aid)) {
        const job = await AssignedJob.findByPk(aid, {
          include: [{ model: Client, as: 'client' }],
          transaction: t
        });
        if (job) {
          const targetCoords = await resolveJobCoordinates(job);
          if (targetCoords) {
            const curLat = Number(checkInLat);
            const curLng = Number(checkInLng);
            if (!Number.isFinite(curLat) || !Number.isFinite(curLng)) {
              await t.rollback();
              return res.status(400).json({
                success: false,
                message: 'GPS location is required to verify you are at the assigned client location. Please enable location access.'
              });
            }
            const distMeters = haversineMeters(curLat, curLng, targetCoords.lat, targetCoords.lng);
            const allowedRadius = 300; // 300 meters
            if (distMeters > allowedRadius) {
              await t.rollback();
              const distText = distMeters >= 1000 ? (distMeters / 1000).toFixed(2) + ' km' : Math.round(distMeters) + ' m';
              return res.status(403).json({
                success: false,
                message: 'You are outside the assigned client location (' + distText + ' away). Form can only be submitted at the assigned client location.',
                distanceMeters: Math.round(distMeters),
                allowedRadiusMeters: allowedRadius
              });
            }
          }
        }
      }
    }

    // If OTP is provided, validate it
    if (clientOtp && phone) {
      // Find the most recent OTP for this phone number
      const otpRecord = await OtpVerify.findOne({
        where: {
          phone: normalizePhone(phone),
          expiresAt: { [Op.gt]: new Date() },
          consumedAt: null // Use consumedAt instead of usedAt
        },
        order: [['createdAt', 'DESC']],
        transaction: t
      });

      if (!otpRecord) {
        await t.rollback();
        return res.status(400).json({
          success: false,
          message: 'No valid OTP found for this phone number. Please request a new OTP.'
        });
      }

      // Verify OTP
      if (otpRecord.code !== clientOtp.trim()) {
        console.log('OTP Mismatch - Expected:', otpRecord.code, 'Got:', clientOtp.trim());
        await t.rollback();
        console.log('Returning Invalid OTP error');
        return res.status(400).json({
          success: false,
          message: 'Invalid OTP'
        });
      }

      // Mark OTP as used
      await otpRecord.update({ consumedAt: new Date() }, { transaction: t });
    }

    const parsedCheckInLat = checkInLat !== undefined && checkInLat !== null && checkInLat !== '' ? Number(checkInLat) : null;
    const parsedCheckInLng = checkInLng !== undefined && checkInLng !== null && checkInLng !== '' ? Number(checkInLng) : null;
    const parsedCheckInAltitude = checkInAltitude !== undefined && checkInAltitude !== null && checkInAltitude !== '' ? Number(checkInAltitude) : null;
    const hasValidGeo = Number.isFinite(parsedCheckInLat) && Number.isFinite(parsedCheckInLng);

    const visit = await SalesVisit.create({
      userId: effectiveUserId,
      visitDate: visitDate ? new Date(visitDate) : new Date(),
      salesPerson: salesPerson || null,
      visitType: visitType || null,
      clientName: clientName || null,
      phone: phone || null,
      clientType: clientType || null,
      location: location || null,
      madeOrder: madeOrder ? String(madeOrder) === 'true' || String(madeOrder) === '1' : false,
      amount: Number(amount || 0) || 0,
      clientOtp: clientOtp || null,
      checkInLat: hasValidGeo ? parsedCheckInLat : null,
      checkInLng: hasValidGeo ? parsedCheckInLng : null,
      checkInAltitude: Number.isFinite(parsedCheckInAltitude) ? parsedCheckInAltitude : null,
      checkInAddress: checkInAddress ? String(checkInAddress).slice(0, 255) : (location ? String(location).slice(0, 255) : null),
      checkInTime: hasValidGeo ? new Date() : null,
    }, { transaction: t });

    // Handle client signature - same pattern as order proof
    if (req.file && req.file.filename) {
      console.log('Saving signature file:', req.file.filename);
      await visit.update({ clientSignatureUrl: `/uploads/${req.file.filename}` }, { transaction: t });
      console.log('Signature saved successfully');
    } else {
      console.log('No signature file received');
    }

    // Note: For now, we're focusing on signature only
    // Attachments can be added later with a separate endpoint or different approach

    // Org features
    let features = { photoRequired: false, geoRequired: false, signatureOrOtpRequired: false };
    try {
      const row = await AppSetting.findOne({ where: { key: 'org_config' } });
      if (row?.value) {
        const cfg = JSON.parse(row.value);
        features = Object.assign(features, cfg?.features || {});
      }
    } catch (_) { }

    // Enforce photo proof if required (disabled for now since we removed attachments)
    // if (features.photoRequired && atts.length === 0) {
    //   return res.status(400).json({ success: false, message: 'At least one photo attachment is required' });
    // }

    // Verified computation
    const hasGeo = Number.isFinite(visit.checkInLat) && Number.isFinite(visit.checkInLng);
    const hasPhoto = false; // No attachments in this version
    const hasSigOrOtp = !!visit.clientSignatureUrl || !!visit.clientOtp;
    const needsSig = !!features.signatureOrOtpRequired;
    const needsGeo = !!features.geoRequired;

    const verified = (
      (needsGeo ? hasGeo : true)
      && (features.photoRequired ? hasPhoto : true)
      && (needsSig ? hasSigOrOtp : true)
    );

    if (verified && visit.verified !== true) {
      await visit.update({ verified: true }, { transaction: t });
    }

    // If linked to an assigned job, mark it IN PROGRESS (admin completes later)
    try {
      const aid = assignedJobId ? Number(assignedJobId) : null;
      if (Number.isFinite(aid)) {
        const job = await AssignedJob.findByPk(aid);
        if (job && job.staffUserId === req.user.id && job.status !== 'complete') {
          await job.update({ status: 'inprogress' }, { transaction: t });
        }
      }
    } catch (_) { }

    await t.commit();
    console.log('Visit form submitted successfully, visitId:', visit.id);
    return res.json({ success: true, visitId: visit.id });
  } catch (e) {
    await t.rollback();
    console.error('Visit form submission error:', e);
    console.error('Error details:', e.message, e.stack);
    return res.status(500).json({ success: false, message: 'Failed to submit visit' });
  }
});

// Get past visits for logged-in staff
router.get('/my-visits', async (req, res) => {
  try {
    const visits = await SalesVisit.findAll({
      where: { userId: req.user.id },
      order: [['visitDate', 'DESC'], ['id', 'DESC']],
      limit: 100,
    });
    return res.json({ success: true, visits });
  } catch (e) {
    console.error('Fetch my-visits error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch your visits' });
  }
});

// Create order (direct or linked to assigned job)
router.post('/orders', upload.single('proof'), async (req, res) => {
  try {
    const body = req.body || {};
    console.log('Create order body:', body); // debug: ensure phone field is present
    const assignedJobId = body.assignedJobId ? Number(body.assignedJobId) : null;
    let clientId = body.clientId ? Number(body.clientId) : null;

    const isAdmin = req.user?.role === 'admin' || req.user?.role === 'superadmin';
    let effectiveOrderUserId = req.user.id;
    if (isAdmin && body.staffUserId) {
      const parsedStaffId = Number(body.staffUserId);
      if (Number.isFinite(parsedStaffId)) {
        effectiveOrderUserId = parsedStaffId;
      }
    }

    if (assignedJobId) {
      const job = await AssignedJob.findByPk(assignedJobId);
      if (!job || (!isAdmin && job.staffUserId !== req.user.id)) {
        return res.status(404).json({ success: false, message: 'Assignment not found' });
      }
      clientId = clientId || job.clientId;
    }

    const orderDate = body.orderDate ? new Date(body.orderDate) : new Date();
    const paymentMethod = body.paymentMethod || null;
    const remarks = body.remarks || null;
    const dealerName = body.dealerName ? String(body.dealerName).trim() : null;
    const checkInLat = body.checkInLat !== undefined && body.checkInLat !== null && body.checkInLat !== '' ? Number(body.checkInLat) : null;
    const checkInLng = body.checkInLng !== undefined && body.checkInLng !== null && body.checkInLng !== '' ? Number(body.checkInLng) : null;
    const checkInAltitude = body.checkInAltitude !== undefined && body.checkInAltitude !== null && body.checkInAltitude !== '' ? Number(body.checkInAltitude) : null;
    const checkInAddress = body.checkInAddress ? String(body.checkInAddress).slice(0, 255) : null;

    // items can be JSON string or array
    let items = [];
    if (Array.isArray(body.items)) items = body.items;
    else if (typeof body.items === 'string') { try { items = JSON.parse(body.items); } catch (_) { items = []; } }

    // compute amounts
    const netAmount = items.reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.price) || 0), 0);
    const gstAmount = Math.round(netAmount * 0.18);
    const totalAmount = netAmount + gstAmount;

    const phoneNumber = normalizePhone(body.phone);

    const order = await Order.create({
      orgAccountId: req.tenantOrgAccountId,
      userId: effectiveOrderUserId,
      clientId: Number.isFinite(clientId) ? clientId : null,
      assignedJobId: Number.isFinite(assignedJobId) ? assignedJobId : null,
      orderDate,
      paymentMethod,
      remarks,
      dealerName,
      phone: phoneNumber || null,
      checkInLat: Number.isFinite(checkInLat) ? checkInLat : null,
      checkInLng: Number.isFinite(checkInLng) ? checkInLng : null,
      checkInAltitude: Number.isFinite(checkInAltitude) ? checkInAltitude : null,
      checkInAddress,
      netAmount,
      gstAmount,
      totalAmount,
    });

    for (const it of items) {
      const qty = Number(it.qty) || 0;
      const price = Number(it.price) || 0;
      const amount = qty * price;
      await OrderItem.create({
        orderId: order.id,
        name: String(it.name || 'Product'),
        size: it.size ? String(it.size) : null,
        qty,
        price,
        amount,
        meta: it.meta || null,
      });
    }

    if (req.file && req.file.filename) {
      await order.update({ proofUrl: `/uploads/${req.file.filename}` });
    }

    const out = await Order.findByPk(order.id, {
      include: [
        { model: Client, as: 'client' },
        { model: AssignedJob, as: 'assignedJob' },
        { model: OrderItem, as: 'items' },
      ]
    });

    // Mark linked job IN PROGRESS (no auto-complete)
    try {
      if (Number.isFinite(assignedJobId)) {
        const job = await AssignedJob.findByPk(assignedJobId);
        if (job && job.staffUserId === req.user.id && job.status !== 'complete') {
          await job.update({ status: 'inprogress' });
        }
      }
    } catch (_) { }

    // Trigger incentive processing
    const salesIncentiveService = require('../services/salesIncentiveService');
    salesIncentiveService.processOrder(order.id).catch(err => console.error('Incentive processing failed:', err));

    // Send SMS to client (use phone entered in order form if available)
    const requestedPhone = String(body.phone || '').trim();
    console.log('Order created, checking SMS: client exists?', !!out.client, 'clientPhone?', out.client?.phone, 'formPhone?', requestedPhone, 'orderPhone?', out.phone);
    try {
      const phoneToUse = out.phone || requestedPhone || (out.client && out.client.phone ? String(out.client.phone) : '');
      if (phoneToUse) {
        const orgAccount = await OrgAccount.findByPk(req.tenantOrgAccountId);
        if (orgAccount) {
          const rowSet = await AppSetting.findOne({ where: { key: 'org_config', orgAccountId: req.tenantOrgAccountId } });
          let canSend = true;
          if (rowSet?.value) {
            try {
              const cfg = JSON.parse(rowSet.value);
              if (cfg?.smsNotificationSettings?.orderCreation === false) canSend = false;
            } catch (_) { }
          }

          if (canSend) {
            const bizName = orgAccount.name || 'Business';

            const d = new Date(out.orderDate || Date.now());
            const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
            const day = d.getDate();
            const m = months[d.getMonth()];
            const suffix = (day % 10 === 1 && day !== 11) ? 'st' : (day % 10 === 2 && day !== 12) ? 'nd' : (day % 10 === 3 && day !== 13) ? 'rd' : 'th';
            const dateStr = `${day}${suffix} ${m}`;
            const cPhone = normalizePhone(phoneToUse);

            // prefer local 10-digit format, but allow 10-12 digits (e.g. 91 prefix)
            let fullPhone = cPhone;
            if (fullPhone.length === 10) fullPhone = '91' + fullPhone;

            if (fullPhone.length >= 10) {
              const smsText = `New Sales Order ${bizName} confirmed for ${dateStr} vetansutra.com ( Powered by Thinktech Software company)`;
              const smsUrl = `http://182.18.162.128/api/mt/SendSMS?APIKEY=85I1g6L9hEeIntNZgQRrzA&senderid=VETANS&channel=Trans&DCS=0&flashsms=0&number=${fullPhone}&text=${encodeURIComponent(smsText)}&route=08`;
              console.log(`Sending Order SMS to ${fullPhone}: ${smsText}`);
              const resp = await fetch(smsUrl);
              console.log('Order SMS Result:', { ok: resp.ok });
            }
          }
        }
      }
    } catch (err) {
      console.error('Failed to send Order SMS:', err);
    }

    return res.json({ success: true, order: out });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to create order' });
  }
});

// Assigned jobs for logged-in staff (filter out deactivated clients)
router.get('/assigned-jobs', async (req, res) => {
  try {
    const rows = await AssignedJob.findAll({
      where: { staffUserId: req.user.id },
      include: [{ model: Client, as: 'client' }],
      order: [['createdAt', 'DESC']],
      limit: 500,
    });
    // Filter out jobs where client is deactivated
    const filtered = rows.filter(j => {
      const c = j.client;
      if (!c) return true; // No client linked, show the job
      return c.active !== false; // Only show if client is active
    });
    return res.json({ success: true, jobs: filtered.map(serializeJobWithClientDealers) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load assigned jobs' });
  }
});

// alias underscore
router.get('/assigned_jobs', async (req, res) => {
  try {
    const rows = await AssignedJob.findAll({
      where: { staffUserId: req.user.id },
      include: [{ model: Client, as: 'client' }],
      order: [['createdAt', 'DESC']],
      limit: 500,
    });
    // Filter out jobs where client is deactivated
    const filtered = rows.filter(j => {
      const c = j.client;
      if (!c) return true;
      return c.active !== false;
    });
    return res.json({ success: true, jobs: filtered.map(serializeJobWithClientDealers) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load assigned jobs' });
  }
});

// Self-assigned job by logged-in staff
const handleCreateSelfAssignedJob = async (req, res) => {
  try {
    const orgId = req.tenantOrgAccountId || req.user?.orgAccountId || null;
    const {
      clientId,
      title,
      description,
      status,
      assignedOn,
      dueDate,
      clientAddress,
      clientLat,
      clientLng,
    } = req.body || {};

    const normalizedClientId = Number(clientId) || null;
    const staffUserId = req.user.id;
    const normalizedDueDate = dueDate ? new Date(dueDate) : null;
    const now = new Date();

    if (!normalizedClientId) {
      return res.status(400).json({ success: false, message: 'Client is required' });
    }

    const duplicateWhere = {
      clientId: normalizedClientId,
      staffUserId,
      status: { [Op.ne]: 'complete' },
      [Op.or]: [{ dueDate: null }, { dueDate: { [Op.gte]: now } }],
    };
    if (orgId) duplicateWhere.orgAccountId = orgId;

    const existing = await AssignedJob.findOne({
      where: duplicateWhere,
      order: [['id', 'DESC']],
    });
    if (existing) {
      return res.status(409).json({
        success: false,
        message: 'You are already assigned to this client until due date. You can reassign after due date expires or complete current assignment.',
      });
    }

    const payload = {
      clientId: normalizedClientId,
      staffUserId,
      title: title ? String(title) : null,
      description: description ? String(description) : null,
      status: status && ['pending', 'inprogress', 'complete'].includes(String(status).toLowerCase()) ? String(status).toLowerCase() : 'pending',
      assignedOn: assignedOn ? new Date(assignedOn) : new Date(),
      dueDate: normalizedDueDate,
      clientAddress: clientAddress ? String(clientAddress).slice(0, 255) : null,
      clientLat: clientLat !== undefined && clientLat !== null ? Number(clientLat) : null,
      clientLng: clientLng !== undefined && clientLng !== null ? Number(clientLng) : null,
      isSelfAssigned: true,
      createdByUserId: staffUserId,
      orgAccountId: orgId,
    };

    const row = await AssignedJob.create(payload);
    const createdWithClient = await AssignedJob.findByPk(row.id, {
      include: [{ model: Client, as: 'client' }]
    });

    return res.json({ success: true, assignment: createdWithClient, job: createdWithClient });
  } catch (e) {
    console.error('Create self-assigned job error:', e);
    return res.status(500).json({ success: false, message: 'Failed to create self assigned job' });
  }
};

// Update self-assigned job by logged-in staff
const handleUpdateSelfAssignedJob = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const job = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    if (!job || job.staffUserId !== req.user.id) {
      return res.status(404).json({ success: false, message: 'Job not found' });
    }

    // Permission check: only self-assigned jobs can be edited by staff
    if (!job.isSelfAssigned) {
      return res.status(403).json({
        success: false,
        message: 'Admin-assigned jobs cannot be edited. You can only edit self-assigned jobs.',
      });
    }

    const {
      clientId,
      title,
      description,
      status,
      dueDate,
      clientAddress,
      clientLat,
      clientLng,
    } = req.body || {};

    const patch = {};
    if (clientId) patch.clientId = Number(clientId);
    if (title !== undefined) patch.title = title ? String(title).trim() : null;
    if (description !== undefined) patch.description = description ? String(description).trim() : null;
    if (status && ['pending', 'inprogress', 'complete'].includes(String(status).toLowerCase())) {
      patch.status = String(status).toLowerCase();
    }
    if (dueDate !== undefined) patch.dueDate = dueDate ? new Date(dueDate) : null;
    if (clientAddress !== undefined) patch.clientAddress = clientAddress ? String(clientAddress).slice(0, 255) : null;
    if (clientLat !== undefined) patch.clientLat = clientLat !== null ? Number(clientLat) : null;
    if (clientLng !== undefined) patch.clientLng = clientLng !== null ? Number(clientLng) : null;

    await job.update(patch);
    const updated = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    return res.json({ success: true, job: updated, assignment: updated });
  } catch (e) {
    console.error('Update self-assigned job error:', e);
    return res.status(500).json({ success: false, message: 'Failed to update assigned job' });
  }
};

router.post('/assigned-jobs', handleCreateSelfAssignedJob);
router.post('/assigned_jobs', handleCreateSelfAssignedJob);
router.put('/assigned-jobs/:id', handleUpdateSelfAssignedJob);
router.put('/assigned_jobs/:id', handleUpdateSelfAssignedJob);

// Assigned job detail
router.get('/assigned-jobs/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    if (!row || row.staffUserId !== req.user.id) return res.status(404).json({ success: false, message: 'Not found' });
    return res.json({ success: true, job: serializeJobWithClientDealers(row) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load job' });
  }
});

// alias underscore
router.get('/assigned_jobs/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    if (!row || row.staffUserId !== req.user.id) return res.status(404).json({ success: false, message: 'Not found' });
    return res.json({ success: true, job: serializeJobWithClientDealers(row) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load job' });
  }
});

// Update assigned job status (captures start/end time and location)
router.put('/assigned-jobs/:id/status', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    if (!row || row.staffUserId !== req.user.id) return res.status(404).json({ success: false, message: 'Not found' });

    const next = String(req.body?.status || '').toLowerCase();
    if (!['pending', 'inprogress', 'complete'].includes(next)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const patch = { status: next };

    if (next === 'inprogress') {
      // First start: set start time and coords once
      if (!row.startedAt) {
        patch.startedAt = new Date();
        const lat = req.body?.startLat;
        const lng = req.body?.startLng;
        const acc = req.body?.startAccuracy;
        if (lat !== undefined && lng !== undefined) {
          const nlat = Number(lat);
          const nlng = Number(lng);
          if (Number.isFinite(nlat) && Number.isFinite(nlng)) {
            patch.startLat = nlat;
            patch.startLng = nlng;
          }
        }
        if (acc !== undefined) {
          const nacc = Number(acc);
          if (Number.isFinite(nacc)) patch.startAccuracy = nacc;
        }
      }
      // Stop job: allow capturing end info while status remains 'inprogress'
      const stop = req.body?.stopJob === true || String(req.body?.stopJob) === '1';
      const elat = req.body?.endLat;
      const elng = req.body?.endLng;
      const eacc = req.body?.endAccuracy;
      if (!row.endedAt && (stop || elat !== undefined || elng !== undefined || eacc !== undefined)) {
        patch.endedAt = new Date();
        if (elat !== undefined && elng !== undefined) {
          const nlat2 = Number(elat);
          const nlng2 = Number(elng);
          if (Number.isFinite(nlat2) && Number.isFinite(nlng2)) {
            patch.endLat = nlat2;
            patch.endLng = nlng2;
          }
        }
        if (eacc !== undefined) {
          const nacc2 = Number(eacc);
          if (Number.isFinite(nacc2)) patch.endAccuracy = nacc2;
        }
      }
    } else if (next === 'complete') {
      // Admin completion: set end timestamp/coords if not yet set
      if (!row.endedAt) {
        patch.endedAt = new Date();
        const elat = req.body?.endLat ?? req.body?.startLat;
        const elng = req.body?.endLng ?? req.body?.startLng;
        const eacc = req.body?.endAccuracy ?? req.body?.startAccuracy;
        if (elat !== undefined && elng !== undefined) {
          const nlat2 = Number(elat);
          const nlng2 = Number(elng);
          if (Number.isFinite(nlat2) && Number.isFinite(nlng2)) {
            patch.endLat = nlat2;
            patch.endLng = nlng2;
          }
        }
        if (eacc !== undefined) {
          const nacc2 = Number(eacc);
          if (Number.isFinite(nacc2)) patch.endAccuracy = nacc2;
        }
      }
    }

    await row.update(patch);
    const fresh = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    return res.json({ success: true, job: fresh });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to update job' });
  }
});

// alias underscore
router.put('/assigned_jobs/:id/status', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    if (!row || row.staffUserId !== req.user.id) return res.status(404).json({ success: false, message: 'Not found' });

    const next = String(req.body?.status || '').toLowerCase();
    if (!['pending', 'inprogress', 'complete'].includes(next)) {
      return res.status(400).json({ success: false, message: 'Invalid status' });
    }

    const patch = { status: next };

    if (next === 'inprogress') {
      if (!row.startedAt) {
        patch.startedAt = new Date();
        const lat = req.body?.startLat;
        const lng = req.body?.startLng;
        const acc = req.body?.startAccuracy;
        if (lat !== undefined && lng !== undefined) {
          const nlat = Number(lat);
          const nlng = Number(lng);
          if (Number.isFinite(nlat) && Number.isFinite(nlng)) {
            patch.startLat = nlat;
            patch.startLng = nlng;
          }
        }
        if (acc !== undefined) {
          const nacc = Number(acc);
          if (Number.isFinite(nacc)) patch.startAccuracy = nacc;
        }
      }
      const stop = req.body?.stopJob === true || String(req.body?.stopJob) === '1';
      const elat = req.body?.endLat;
      const elng = req.body?.endLng;
      const eacc = req.body?.endAccuracy;
      if (!row.endedAt && (stop || elat !== undefined || elng !== undefined || eacc !== undefined)) {
        patch.endedAt = new Date();
        if (elat !== undefined && elng !== undefined) {
          const nlat2 = Number(elat);
          const nlng2 = Number(elng);
          if (Number.isFinite(nlat2) && Number.isFinite(nlng2)) {
            patch.endLat = nlat2;
            patch.endLng = nlng2;
          }
        }
        if (eacc !== undefined) {
          const nacc2 = Number(eacc);
          if (Number.isFinite(nacc2)) patch.endAccuracy = nacc2;
        }
      }
    } else if (next === 'complete') {
      if (!row.endedAt) {
        patch.endedAt = new Date();
        const elat = req.body?.endLat ?? req.body?.startLat;
        const elng = req.body?.endLng ?? req.body?.startLng;
        const eacc = req.body?.endAccuracy ?? req.body?.startAccuracy;
        if (elat !== undefined && elng !== undefined) {
          const nlat2 = Number(elat);
          const nlng2 = Number(elng);
          if (Number.isFinite(nlat2) && Number.isFinite(nlng2)) {
            patch.endLat = nlat2;
            patch.endLng = nlng2;
          }
        }
        if (eacc !== undefined) {
          const nacc2 = Number(eacc);
          if (Number.isFinite(nacc2)) patch.endAccuracy = nacc2;
        }
      }
    }

    await row.update(patch);
    const fresh = await AssignedJob.findByPk(id, { include: [{ model: Client, as: 'client' }] });
    return res.json({ success: true, job: fresh });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to update job' });
  }
});

// Daily summary for a given date (YYYY-MM-DD)
router.get('/summary', async (req, res) => {
  try {
    const date = req.query.date || new Date().toISOString().slice(0, 10);
    const start = new Date(`${date}T00:00:00`);
    const end = new Date(`${date}T23:59:59.999`);

    // Visits for conversion rate denominator
    const visits = await SalesVisit.findAll({ where: { userId: req.user.id, visitDate: { [Op.between]: [start, end] } } });

    // Orders for the day
    const orders = await Order.findAll({ where: { userId: req.user.id, orderDate: { [Op.between]: [start, end] } } });

    const totalAmount = orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
    const totalOrders = orders.length;
    const totalVisits = visits.length || 1; // avoid divide-by-zero
    const conversionRate = Math.round((totalOrders / totalVisits) * 100);
    const avgOrderValue = totalOrders > 0 ? Math.round(totalAmount / totalOrders) : 0;

    const summary = { date, totalAmount, totalOrders, conversionRate, avgOrderValue, target: 0 };

    return res.json({ success: true, summary });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load summary' });
  }
});

// Weekly sales data for a given date range
router.get('/weekly', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    const start = startDate ? new Date(`${startDate}T00:00:00`) : new Date();
    const end = endDate ? new Date(`${endDate}T23:59:59.999`) : new Date();

    // Get orders for each day of the week
    const weeklyData = [];
    const current = new Date(start);

    for (let i = 0; i < 7; i++) {
      const dayStart = new Date(current);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(current);
      dayEnd.setHours(23, 59, 59, 999);

      const orders = await Order.findAll({
        where: {
          userId: req.user.id,
          orderDate: { [Op.between]: [dayStart, dayEnd] }
        }
      });

      const totalAmount = orders.reduce((s, o) => s + Number(o.totalAmount || 0), 0);
      weeklyData.push(totalAmount);

      current.setDate(current.getDate() + 1);
    }

    return res.json({ success: true, data: weeklyData });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load weekly data' });
  }
});

// Current target for logged-in staff
router.get('/targets/current', async (req, res) => {
  try {
    const period = ['daily', 'weekly', 'monthly'].includes(String(req.query?.period)) ? String(req.query.period) : 'daily';
    const tgt = await SalesTarget.findOne({
      where: { staffUserId: req.user.id, period },
      order: [['periodDate', 'DESC']],
    });
    return res.json({ success: true, target: tgt || null });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load target' });
  }
});

// Incentive target for logged-in staff
router.get('/incentives/current', async (req, res) => {
  try {
    const period = ['daily', 'weekly', 'monthly'].includes(String(req.query?.period)) ? String(req.query.period) : 'daily';
    const row = await IncentiveTarget.findOne({
      where: { staffUserId: req.user.id, period, active: true },
      order: [['periodDate', 'DESC']],
    });
    return res.json({ success: true, incentive: row || null });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Failed to load incentive' });
  }
});

// Get orders for logged-in staff
router.get('/my-orders', async (req, res) => {
  try {
    const orders = await Order.findAll({
      where: { userId: req.user.id },
      include: [
        { model: Client, as: 'client' },
        { model: OrderItem, as: 'items' },
      ],
      order: [['orderDate', 'DESC'], ['id', 'DESC']],
      limit: 100,
    });
    return res.json({ success: true, orders });
  } catch (e) {
    console.error('Fetch my-orders error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch your orders' });
  }
});

// Get clients assigned to the staff (both formal jobs and direct assignments)
router.get('/my-clients', async (req, res) => {
  try {
    const staffId = req.user.id;
    const orgId = req.tenantOrgAccountId || req.user?.orgAccountId;

    // Get clients from direct ClientAssignments (ss2)
    const user = await User.findByPk(staffId, {
      include: [{
        model: Client,
        as: 'staffClients',
        where: { orgAccountId: orgId, active: { [Op.ne]: false } },
        through: { attributes: [] },
        required: false
      }]
    });
    const clients = (user?.staffClients || []).map(c => ({
      id: c.id,
      name: c.name,
      phone: c.phone,
      clientType: c.clientType || null,
      location: c.location || null,
      dealers: extractDealersFromClient(c),
    }));

    return res.json({ success: true, clients });
  } catch (e) {
    console.error('Fetch my-clients error:', e);
    return res.status(500).json({ success: false, message: 'Failed to fetch your clients' });
  }
});

// PDF Reports for Visits
router.get('/visits/report/pdf', async (req, res) => {
  try {
    const { startDate, endDate, verified, visitType, userId, search } = req.query || {};
    const { generateVisitsReportPDF } = require('../services/salesPdfService');

    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    let targetUserId = req.user.id;
    if (isAdmin) {
      targetUserId = userId ? Number(userId) : null;
    }

    let effectiveOrgId = req.tenantOrgAccountId || req.user.orgAccountId;
    if (!effectiveOrgId && req.query.orgId) effectiveOrgId = Number(req.query.orgId);
    if (!effectiveOrgId && req.headers['x-org-id']) effectiveOrgId = Number(req.headers['x-org-id']);

    const result = await generateVisitsReportPDF({
      orgAccountId: effectiveOrgId,
      userId: targetUserId,
      startDate: startDate || null,
      endDate: endDate || null,
      verified: verified || null,
      visitType: visitType || null,
      search: search || null
    });

    if (!result || !result.pdfBuffer) {
      return res.status(404).json({ success: false, message: 'Failed to generate visits PDF' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const disposition = isDownload ? 'attachment' : 'inline';
    const filename = `Visits_Report_${new Date().toISOString().slice(0, 10)}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', result.pdfBuffer.length);
    return res.end(result.pdfBuffer);
  } catch (err) {
    console.error('Error generating visits report PDF:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate visits report PDF' });
  }
});

// PDF Reports for Orders
router.get('/orders/report/pdf', async (req, res) => {
  try {
    const { startDate, endDate, paymentMethod, userId, search } = req.query || {};
    const { generateOrdersReportPDF } = require('../services/salesPdfService');

    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    let targetUserId = req.user.id;
    if (isAdmin) {
      targetUserId = userId ? Number(userId) : null;
    }

    let effectiveOrgId = req.tenantOrgAccountId || req.user.orgAccountId;
    if (!effectiveOrgId && req.query.orgId) effectiveOrgId = Number(req.query.orgId);
    if (!effectiveOrgId && req.headers['x-org-id']) effectiveOrgId = Number(req.headers['x-org-id']);

    const result = await generateOrdersReportPDF({
      orgAccountId: effectiveOrgId,
      userId: targetUserId,
      startDate: startDate || null,
      endDate: endDate || null,
      paymentMethod: paymentMethod || null,
      search: search || null
    });

    if (!result || !result.pdfBuffer) {
      return res.status(404).json({ success: false, message: 'Failed to generate orders PDF' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const disposition = isDownload ? 'attachment' : 'inline';
    const filename = `Orders_Report_${new Date().toISOString().slice(0, 10)}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', result.pdfBuffer.length);
    return res.end(result.pdfBuffer);
  } catch (err) {
    console.error('Error generating orders report PDF:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate orders report PDF' });
  }
});


// PDF Reports for Assigned Jobs
const handleAssignedJobsReportPdf = async (req, res) => {
  try {
    const { startDate, endDate, status, userId, search } = req.query || {};
    const { generateAssignedJobsReportPDF } = require('../services/salesPdfService');

    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    let targetUserId = req.user.id;
    if (isAdmin) {
      targetUserId = userId ? Number(userId) : null;
    }

    let effectiveOrgId = req.tenantOrgAccountId || req.user.orgAccountId;
    if (!effectiveOrgId && req.query.orgId) effectiveOrgId = Number(req.query.orgId);
    if (!effectiveOrgId && req.headers['x-org-id']) effectiveOrgId = Number(req.headers['x-org-id']);

    const result = await generateAssignedJobsReportPDF({
      orgAccountId: effectiveOrgId,
      userId: targetUserId,
      startDate: startDate || null,
      endDate: endDate || null,
      status: status || null,
      search: search || null
    });

    if (!result || !result.pdfBuffer) {
      return res.status(404).json({ success: false, message: 'Failed to generate assigned jobs PDF' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const disposition = isDownload ? 'attachment' : 'inline';
    const filename = `Assigned_Jobs_Report_${new Date().toISOString().slice(0, 10)}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', result.pdfBuffer.length);
    return res.end(result.pdfBuffer);
  } catch (err) {
    console.error('Error generating assigned jobs report PDF:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate assigned jobs report PDF' });
  }
};

router.get('/assigned-jobs/report/pdf', handleAssignedJobsReportPdf);
router.get('/assigned_jobs/report/pdf', handleAssignedJobsReportPdf);

module.exports = router;
