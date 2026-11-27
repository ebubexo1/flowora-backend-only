const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Automation = require('../models/Automation');
const AutomationLog = require('../models/AutomationLog');
const AutomationExecution = require('../models/AutomationExecution');
const requireAuth = require('../middleware/auth');
const { requireFeature } = require('../middleware/plan');
const { getNextRun } = require('../utils/schedule');

const TRIGGERS = ['schedule', 'new_member'];
const CHANNELS = ['email', 'sms', 'whatsapp'];
const AUDIENCE_MODES = ['all', 'new', 'group', 'selected'];
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const MAX_LEAD_MINUTES = 7 * 24 * 60;

const asText = (value, max) => String(value ?? '').trim().slice(0, max);

function readReminder(raw, currentLeadMinutes) {
  const reminder = raw && typeof raw === 'object' ? raw : {};

  let leadMinutes = currentLeadMinutes ?? null;
  if (reminder.leadMinutes !== undefined && reminder.leadMinutes !== null && reminder.leadMinutes !== '') {
    const lead = Number(reminder.leadMinutes);
    if (!Number.isFinite(lead) || lead < 0 || lead > MAX_LEAD_MINUTES) {
      return { error: 'Reminder lead time must be between 0 minutes and 7 days.' };
    }
    leadMinutes = Math.round(lead);
  }

  const rawDays = reminder.daysBefore;
  const daysBefore = rawDays === undefined || rawDays === null || rawDays === ''
    ? 1
    : Number(rawDays);
  if (!Number.isFinite(daysBefore) || daysBefore < 0 || daysBefore > 7) {
    return { error: 'Reminder days must be between 0 and 7.' };
  }

  const atTime = reminder.atTime ? String(reminder.atTime) : '10:00';
  if (!TIME_RE.test(atTime)) {
    return { error: 'Reminder time must look like 09:30.' };
  }

  return {
    value: {
      leadMinutes,
      daysBefore: Math.round(daysBefore),
      atTime,
    },
  };
}

// Validates a create (existing = null) or a partial update (existing = doc).
// Returns { value } for the fields that should be written, or { error }.
function validateAutomation(body, existing = null) {
  const errors = [];
  const value = {};

  const name = body.name !== undefined ? asText(body.name, 120) : existing?.name;
  if (!name) errors.push('Give this automation a name.');
  else value.name = name;

  if (body.description !== undefined) {
    value.description = asText(body.description, 300);
  }

  const trigger = body.trigger !== undefined ? String(body.trigger) : (existing?.trigger || 'schedule');
  if (!TRIGGERS.includes(trigger)) errors.push('Unknown automation trigger.');
  else value.trigger = trigger;

  const channel = body.channel !== undefined ? String(body.channel) : (existing?.channel || 'email');
  if (!CHANNELS.includes(channel)) errors.push('Unknown message channel.');
  else if (channel === 'sms') errors.push('SMS messaging is coming soon.');
  else value.channel = channel;

  const template = body.messageTemplate !== undefined
    ? String(body.messageTemplate)
    : existing?.messageTemplate;
  if (!template || !template.trim()) errors.push('Write the message to send.');
  else if (template.length > 2000) errors.push('The message is too long (max 2000 characters).');
  else value.messageTemplate = template.trim();

  if (trigger === 'schedule') {
    const dayOfWeek = body.dayOfWeek !== undefined
      ? Number(body.dayOfWeek)
      : (Number.isInteger(existing?.dayOfWeek) ? existing.dayOfWeek : 0);
    if (!Number.isInteger(dayOfWeek) || dayOfWeek < 0 || dayOfWeek > 6) {
      errors.push('Pick a valid day of the week.');
    } else {
      value.dayOfWeek = dayOfWeek;
    }

    const startTime = body.startTime !== undefined ? String(body.startTime) : (existing?.startTime || '09:00');
    if (!TIME_RE.test(startTime)) errors.push('Service start time must look like 09:00.');
    else value.startTime = startTime;

    const endTime = body.endTime !== undefined ? String(body.endTime) : (existing?.endTime || '');
    if (endTime && !TIME_RE.test(endTime)) errors.push('Service end time must look like 11:30.');
    else value.endTime = endTime;

    value.timezone = asText(body.timezone ?? existing?.timezone ?? 'Africa/Lagos', 60) || 'Africa/Lagos';

    if (body.reminder !== undefined || !existing) {
      const reminder = readReminder(body.reminder || {}, existing?.reminder?.leadMinutes);
      if (reminder.error) errors.push(reminder.error);
      else value.reminder = reminder.value;
    }
  } else if (!existing) {
    // Welcome automations are not scheduled; keep the schema defaults.
    value.reminder = { leadMinutes: null, daysBefore: 1, atTime: '10:00' };
  }

  const rawAudience = body.audience && typeof body.audience === 'object' ? body.audience : {};
  const baseAudience = existing?.audience || {};
  const mode = rawAudience.mode !== undefined ? String(rawAudience.mode) : (baseAudience.mode || 'all');

  if (!AUDIENCE_MODES.includes(mode)) {
    errors.push('Unknown audience.');
  } else {
    const rawIds = Array.isArray(rawAudience.customerIds)
      ? rawAudience.customerIds
      : (baseAudience.customerIds || []);
    const ids = [...new Set(
      rawIds
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
        .map(String)
    )].slice(0, 1000);

    const rawNewDays = Number(rawAudience.newWithinDays ?? baseAudience.newWithinDays ?? 30);
    const newWithinDays = Number.isFinite(rawNewDays)
      ? Math.min(Math.max(Math.round(rawNewDays), 1), 365)
      : 30;

    const audience = {
      mode,
      newWithinDays,
      tag: asText(rawAudience.tag ?? baseAudience.tag ?? '', 60),
      customerIds: ids,
    };

    if (mode === 'selected' && ids.length === 0) {
      errors.push('Choose at least one member for this audience.');
    } else if (mode === 'group' && !audience.tag) {
      errors.push('Type the group tag this audience should match.');
    } else {
      value.audience = audience;
    }
  }

  if (errors.length) return { error: errors[0] };
  return { value };
}

const withNextRun = (automation) => {
  const next = getNextRun(new Date(), automation);
  return {
    ...automation.toObject(),
    nextRunDisplay: next ? next.display : null,
    nextRunAt: next ? next.at : null,
  };
};

// ── GET /api/automations — list ───────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const automations = await Automation.find({ userId: req.user.id }).sort({ createdAt: -1 });
    res.json({ automations: automations.map(withNextRun) });
  } catch (err) {
    console.error('Error fetching automations:', err.message);
    res.status(500).json({ error: 'Failed to fetch automations' });
  }
});

// ── GET /api/automations/logs — message log ───────────────────────────────
router.get('/logs', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const logs = await AutomationLog.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(limit)
      .populate('customerId', 'name email phone')
      .populate('automationId', 'name');
    res.json({ logs });
  } catch (err) {
    console.error('Error fetching logs:', err.message);
    res.status(500).json({ error: 'Failed to fetch message log' });
  }
});

// ── POST /api/automations — create ────────────────────────────────────────
router.post('/', requireAuth, requireFeature('communications'), async (req, res) => {
  const result = validateAutomation(req.body, null);
  if (result.error) return res.status(400).json({ error: result.error });

  try {
    const automation = await Automation.create({
      userId: req.user.id,
      status: 'active',
      ...result.value,
    });
    res.status(201).json({ automation: withNextRun(automation) });
  } catch (err) {
    if (err?.name === 'ValidationError') {
      const first = Object.values(err.errors)[0];
      return res.status(400).json({ error: first?.message || 'Invalid automation.' });
    }
    console.error('Error creating automation:', err.message);
    res.status(500).json({ error: 'Failed to create automation' });
  }
});

// ── PATCH /api/automations/:id — update ───────────────────────────────────
router.patch('/:id', requireAuth, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid automation' });
  }

  try {
    const automation = await Automation.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!automation) return res.status(404).json({ error: 'Automation not found' });

    const result = validateAutomation(req.body, automation);
    if (result.error) return res.status(400).json({ error: result.error });

    Object.assign(automation, result.value);
    automation.updatedAt = new Date();
    await automation.save();

    res.json({ automation: withNextRun(automation) });
  } catch (err) {
    if (err?.name === 'ValidationError') {
      const first = Object.values(err.errors)[0];
      return res.status(400).json({ error: first?.message || 'Invalid automation.' });
    }
    console.error('Error updating automation:', err.message);
    res.status(500).json({ error: 'Failed to update automation' });
  }
});

// ── DELETE /api/automations/:id ───────────────────────────────────────────
router.delete('/:id', requireAuth, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid automation' });
  }

  try {
    const deleted = await Automation.findOneAndDelete({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!deleted) return res.status(404).json({ error: 'Automation not found' });

    await Promise.all([
      AutomationLog.deleteMany({ automationId: deleted._id }),
      AutomationExecution.deleteMany({ automationId: deleted._id }),
    ]);

    res.json({ success: true });
  } catch (err) {
    console.error('Error deleting automation:', err.message);
    res.status(500).json({ error: 'Failed to delete automation' });
  }
});

// ── PATCH /api/automations/:id/pause ─────────────────────────────────────
router.patch('/:id/pause', requireAuth, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid automation' });
  }
  try {
    const automation = await Automation.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: { status: 'paused', updatedAt: new Date() } },
      { new: true }
    );
    if (!automation) return res.status(404).json({ error: 'Automation not found' });
    res.json({ automation: withNextRun(automation) });
  } catch (err) {
    console.error('Error pausing automation:', err.message);
    res.status(500).json({ error: 'Failed to pause automation' });
  }
});

// ── PATCH /api/automations/:id/resume ────────────────────────────────────
router.patch('/:id/resume', requireAuth, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid automation' });
  }
  try {
    const automation = await Automation.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: { status: 'active', updatedAt: new Date() } },
      { new: true }
    );
    if (!automation) return res.status(404).json({ error: 'Automation not found' });
    res.json({ automation: withNextRun(automation) });
  } catch (err) {
    console.error('Error resuming automation:', err.message);
    res.status(500).json({ error: 'Failed to resume automation' });
  }
});

module.exports = router;
