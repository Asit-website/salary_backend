const express = require('express');
const { sequelize, Ticket, TicketHistory, TicketAssignee, User, StaffProfile } = require('../models');
const { Op } = require('sequelize');
const { authRequired } = require('../middleware/auth');
const { tenantEnforce } = require('../middleware/tenant');
const { upload } = require('../upload');

const router = express.Router();

router.use(authRequired);
router.use(tenantEnforce);

function getAllocatedUserIds(body = {}) {
    let rawIds = body.allocatedToIds;
    if (typeof rawIds === 'string') {
        try {
            rawIds = JSON.parse(rawIds);
        } catch (_) {
            rawIds = [rawIds];
        }
    }
    if (!Array.isArray(rawIds)) rawIds = rawIds !== undefined ? [rawIds] : [body.allocatedTo];

    return [...new Set(rawIds.map(Number).filter(id => Number.isInteger(id) && id > 0))];
}

async function validateAllocatedUsers(userIds, orgAccountId) {
    if (userIds.length === 0) return false;
    const count = await User.count({
        where: {
            id: { [Op.in]: userIds },
            orgAccountId
        }
    });
    return count === userIds.length;
}

// List tickets (both assigned to me and created by me)
router.get('/my', async (req, res) => {
    try {
        const assignedRows = await TicketAssignee.findAll({
            where: { userId: req.user.id },
            attributes: ['ticketId']
        });
        const assignedTicketIds = assignedRows.map(row => row.ticketId);
        const tickets = await Ticket.findAll({
            where: {
                orgAccountId: req.tenantOrgAccountId,
                [Op.or]: [
                    { allocatedBy: req.user.id },
                    { allocatedTo: req.user.id },
                    ...(assignedTicketIds.length ? [{ id: { [Op.in]: assignedTicketIds } }] : [])
                ]
            },
            include: [
                {
                    model: User,
                    as: 'creator',
                    attributes: ['id', 'role', 'phone'],
                    include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
                },
                {
                    model: User,
                    as: 'assignee',
                    attributes: ['id', 'role', 'phone'],
                    include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
                },
                {
                    model: User,
                    as: 'assignedStaff',
                    attributes: ['id', 'role', 'phone'],
                    through: { attributes: [] },
                    include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
                },
                {
                    model: User,
                    as: 'updater',
                    attributes: ['id', 'role', 'phone'],
                    include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
                },
                {
                    model: User,
                    as: 'closedBy',
                    attributes: ['id', 'role', 'phone'],
                    include: [{ model: StaffProfile, as: 'profile', attributes: ['name'] }]
                }
            ],
            order: [['created_at', 'DESC']]
        });
        res.json(tickets);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

function cleanDueDate(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    if (!s || s === 'null' || s === 'undefined') return null;
    return s.slice(0, 10);
}

function cleanPriority(raw) {
    const p = String(raw || 'MEDIUM').toUpperCase();
    return ['LOW', 'MEDIUM', 'HIGH'].includes(p) ? p : 'MEDIUM';
}

// Create ticket
router.post('/', upload.single('attachment'), async (req, res) => {
    try {
        const { title, description, priority, dueDate, ticketId } = req.body || {};
        const cleanTitle = title ? String(title).trim() : '';
        const assigneeIds = getAllocatedUserIds(req.body);

        if (!cleanTitle || assigneeIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Title and at least one assignee are required' });
        }
        if (!(await validateAllocatedUsers(assigneeIds, req.tenantOrgAccountId))) {
            return res.status(400).json({ success: false, message: 'One or more selected staff members are invalid' });
        }

        const finalTicketId = ticketId && String(ticketId).trim()
            ? String(ticketId).trim()
            : 'TKT-' + Date.now();

        const existing = await Ticket.findOne({ where: { ticketId: finalTicketId } });
        if (existing) {
            return res.status(400).json({ success: false, message: 'Ticket ID must be unique' });
        }

        const ticketData = {
            orgAccountId: req.tenantOrgAccountId,
            allocatedBy: req.user.id,
            allocatedTo: assigneeIds[0],
            title: cleanTitle,
            ticketId: finalTicketId,
            description: description ? String(description).trim() : '',
            priority: cleanPriority(priority),
            dueDate: cleanDueDate(dueDate),
            status: 'SCHEDULE',
            updatedBy: req.user.id
        };

        if (req.file) {
            ticketData.attachment = '/uploads/' + req.file.filename;
        }

        const ticket = await sequelize.transaction(async transaction => {
            const createdTicket = await Ticket.create(ticketData, { transaction });
            await createdTicket.setAssignedStaff(assigneeIds, { transaction });
            await TicketHistory.create({
                ticketId: createdTicket.id,
                updatedById: req.user.id,
                oldStatus: 'NONE',
                newStatus: 'SCHEDULE',
                remarks: 'Ticket created via app'
            }, { transaction });
            return createdTicket;
        });

        res.status(201).json(ticket);
    } catch (error) {
        console.error('Create ticket error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// Update ticket status/remarks
router.patch('/:id/status', async (req, res) => {
    try {
        const { status, remarks } = req.body;
        const ticket = await Ticket.findOne({
            where: { id: req.params.id, orgAccountId: req.tenantOrgAccountId }
        });

        if (!ticket) return res.status(404).json({ message: 'Ticket not found' });

        if (ticket.isClosed) {
            return res.status(403).json({ message: 'Ticket is closed by admin and cannot be modified' });
        }

        const oldStatus = ticket.status;
        await ticket.update({ status, remarks, updatedBy: req.user.id });

        await TicketHistory.create({
            ticketId: ticket.id,
            updatedById: req.user.id,
            oldStatus,
            newStatus: status || oldStatus,
            remarks
        });

        res.json(ticket);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Update ticket details (creator only)
router.patch('/:id', upload.single('attachment'), async (req, res) => {
    try {
        const ticket = await Ticket.findOne({
            where: {
                id: req.params.id,
                allocatedBy: req.user.id, // creator
                orgAccountId: req.tenantOrgAccountId
            }
        });

        if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found or unauthorized' });

        if (ticket.isClosed) {
            return res.status(403).json({ success: false, message: 'Ticket is closed and cannot be edited' });
        }

        const { title, description, priority, dueDate, ticketId } = req.body || {};
        const oldStatus = ticket.status;
        const cleanTitle = title ? String(title).trim() : ticket.title;
        const assigneeIds = req.body?.allocatedToIds !== undefined || req.body?.allocatedTo !== undefined
            ? getAllocatedUserIds(req.body)
            : [Number(ticket.allocatedTo)];
        if (assigneeIds.length === 0) {
            return res.status(400).json({ success: false, message: 'Please select at least one staff member' });
        }
        if (!(await validateAllocatedUsers(assigneeIds, req.tenantOrgAccountId))) {
            return res.status(400).json({ success: false, message: 'One or more selected staff members are invalid' });
        }

        let nextTicketId = ticket.ticketId;
        if (ticketId && String(ticketId).trim() && String(ticketId).trim() !== ticket.ticketId) {
            nextTicketId = String(ticketId).trim();
            const existing = await Ticket.findOne({
                where: { ticketId: nextTicketId, id: { [Op.ne]: ticket.id } }
            });
            if (existing) {
                return res.status(400).json({ success: false, message: 'Ticket ID must be unique' });
            }
        }

        const updateData = {
            title: cleanTitle,
            ticketId: nextTicketId,
            description: description !== undefined ? String(description).trim() : ticket.description,
            priority: priority ? cleanPriority(priority) : ticket.priority,
            dueDate: dueDate !== undefined ? cleanDueDate(dueDate) : ticket.dueDate,
            allocatedTo: assigneeIds[0],
            updatedBy: req.user.id
        };
        if (req.file) {
            updateData.attachment = '/uploads/' + req.file.filename;
        }

        await sequelize.transaction(async transaction => {
            await ticket.update(updateData, { transaction });
            await ticket.setAssignedStaff(assigneeIds, { transaction });
            await TicketHistory.create({
                ticketId: ticket.id,
                updatedById: req.user.id,
                oldStatus,
                newStatus: oldStatus,
                remarks: 'Ticket details updated via app'
            }, { transaction });
        });

        res.json(ticket);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Get staff list for allocation (includes self so users can self-assign tickets)
router.get('/staff', async (req, res) => {
    try {
        const staff = await User.findAll({
            where: {
                orgAccountId: req.tenantOrgAccountId
            },
            attributes: ['id', 'phone', 'role'],
            include: [{
                model: StaffProfile,
                as: 'profile',
                attributes: ['name', 'department', 'designation']
            }]
        });
        const formatted = staff
            .map((member) => {
                const plain = member.toJSON();
                return {
                    ...plain,
                    isSelf: Number(plain.id) === Number(req.user.id)
                };
            })
            .sort((a, b) => Number(b.isSelf) - Number(a.isSelf));
        res.json(formatted);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// Export Tickets Report as PDF
router.get('/report/pdf', async (req, res) => {
  try {
    const { startDate, endDate, status, priority, search, userId } = req.query || {};
    const { generateTicketsReportPDF } = require('../services/meetingTicketPdfService');

    const isAdmin = req.user.role === 'admin' || req.user.role === 'superadmin';
    let targetUserId = req.user.id;
    if (isAdmin) {
      targetUserId = userId ? Number(userId) : null;
    }

    let effectiveOrgId = req.tenantOrgAccountId || req.user.orgAccountId;
    if (!effectiveOrgId && req.query.orgId) effectiveOrgId = Number(req.query.orgId);
    if (!effectiveOrgId && req.headers['x-org-id']) effectiveOrgId = Number(req.headers['x-org-id']);

    const result = await generateTicketsReportPDF({
      orgAccountId: effectiveOrgId,
      userId: targetUserId,
      startDate: startDate || null,
      endDate: endDate || null,
      status: status || null,
      priority: priority || null,
      search: search || null
    });

    if (!result || !result.pdfBuffer) {
      return res.status(404).json({ success: false, message: 'Failed to generate tickets PDF' });
    }

    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const disposition = isDownload ? 'attachment' : 'inline';
    const filename = `Tickets_Report_${new Date().toISOString().slice(0, 10)}.pdf`;

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
    res.setHeader('Content-Length', result.pdfBuffer.length);
    return res.end(result.pdfBuffer);
  } catch (err) {
    console.error('Error generating tickets report PDF:', err);
    return res.status(500).json({ success: false, message: 'Failed to generate tickets report PDF' });
  }
});

module.exports = router;
