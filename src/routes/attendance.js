const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Attendance = require('../models/Attendance');
const Customer = require('../models/Customer');
const requireAuth = require('../middleware/auth');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const isValidDate = (value) => {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime());
};

const monthKey = (date) => (typeof date === 'string' ? date.slice(0, 7) : '');

const presentCount = (doc) => (doc.memberIds?.length || 0) + (doc.visitors || 0);

const serialize = (doc) => ({
  ...doc.toObject(),
  presentCount: presentCount(doc),
});

// Filters submitted member ids down to members that actually belong to this
// church. Never trust ids from the client: another church's member ids must
// not be attachable to this church's attendance sheet.
async function resolveMemberIds(userId, rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const ids = [...new Set(
    rawIds
      .filter((id) => typeof id === 'string' && mongoose.Types.ObjectId.isValid(id))
      .map(String)
  )];
  if (ids.length === 0) return [];
  const owned = await Customer.find({ _id: { $in: ids }, userId }, '_id').lean();
  return owned.map((doc) => doc._id);
}

function readPayload(body) {
  const date = body?.date;
  const serviceType = typeof body?.serviceType === 'string' ? body.serviceType.trim() : '';
  const visitors = Number(body?.visitors ?? 0);
  const notes = typeof body?.notes === 'string' ? body.notes.trim() : '';

  const errors = [];
  if (!isValidDate(date)) errors.push('A valid date (YYYY-MM-DD) is required.');
  if (!serviceType) errors.push('Service type is required.');
  if (serviceType.length > 60) errors.push('Service type is too long.');
  if (!Number.isFinite(visitors) || visitors < 0 || visitors > 100000) {
    errors.push('Visitors must be a number of 0 or more.');
  }

  return {
    errors,
    value: { date, serviceType, visitors: Math.round(visitors), notes },
  };
}

// ── Summary ───────────────────────────────────────────────────────────────
// Registered before /:id so "summary" is never treated as an id.
router.get('/summary', requireAuth, async (req, res) => {
  try {
    const sessions = await Attendance.find({ userId: req.user.id })
      .sort({ date: -1, createdAt: -1 })
      .limit(60)
      .lean();

    const counts = sessions.map((s) => ({
      date: s.date,
      serviceType: s.serviceType,
      count: (s.memberIds?.length || 0) + (s.visitors || 0),
    }));

    const currentMonth = new Date().toISOString().slice(0, 7);
    const thisMonth = counts.filter((s) => monthKey(s.date) === currentMonth);
    const lastEight = counts.slice(0, 8);
    const average = (list) =>
      list.length ? Math.round(list.reduce((sum, s) => sum + s.count, 0) / list.length) : 0;

    res.json({
      success: true,
      summary: {
        totalServices: counts.length,
        lastSession: counts[0] || null,
        averageLastEight: average(lastEight),
        servicesThisMonth: thisMonth.length,
        averageThisMonth: average(thisMonth),
        visitorsThisMonth: sessions
          .filter((s) => monthKey(s.date) === currentMonth)
          .reduce((sum, s) => sum + (s.visitors || 0), 0),
        trend: lastEight.slice().reverse(),
      },
    });
  } catch (err) {
    console.error('Attendance summary error:', err.stack || err);
    res.status(500).json({ error: 'Failed to load attendance summary' });
  }
});

// ── List recent services ──────────────────────────────────────────────────
router.get('/', requireAuth, async (req, res) => {
  try {
    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(Math.max(requested, 1), 90) : 30;

    const sessions = await Attendance.find({ userId: req.user.id })
      .sort({ date: -1, createdAt: -1 })
      .limit(limit);

    res.json({ success: true, sessions: sessions.map(serialize) });
  } catch (err) {
    console.error('List attendance error:', err.stack || err);
    res.status(500).json({ error: 'Failed to load attendance' });
  }
});

// ── Single service with member details (for editing) ──────────────────────
router.get('/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid attendance record' });
    }
    const session = await Attendance.findOne({
      _id: req.params.id,
      userId: req.user.id,
    }).populate('memberIds', 'name phone email');

    if (!session) return res.status(404).json({ error: 'Attendance record not found' });
    res.json({ success: true, session: serialize(session) });
  } catch (err) {
    console.error('Get attendance error:', err.stack || err);
    res.status(500).json({ error: 'Failed to load attendance record' });
  }
});

// ── Record attendance (upsert per date + service type) ────────────────────
router.post('/', requireAuth, async (req, res) => {
  const { errors, value } = readPayload(req.body);
  if (errors.length) return res.status(400).json({ error: errors[0] });

  try {
    const memberIds = await resolveMemberIds(req.user.id, req.body?.memberIds);

    const session = await Attendance.findOneAndUpdate(
      { userId: req.user.id, date: value.date, serviceType: value.serviceType },
      {
        $set: {
          memberIds,
          visitors: value.visitors,
          notes: value.notes,
          updatedAt: new Date(),
        },
      },
      { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true }
    );

    res.status(201).json({ success: true, session: serialize(session) });
  } catch (err) {
    // Two quick saves for the same service can race past the upsert; the
    // unique index then rejects one of them. Treat that as an update.
    if (err?.code === 11000) {
      try {
        const session = await Attendance.findOneAndUpdate(
          { userId: req.user.id, date: value.date, serviceType: value.serviceType },
          { $set: { memberIds: await resolveMemberIds(req.user.id, req.body?.memberIds), visitors: value.visitors, notes: value.notes, updatedAt: new Date() } },
          { new: true }
        );
        return res.status(201).json({ success: true, session: serialize(session) });
      } catch (retryErr) {
        console.error('Save attendance retry error:', retryErr.stack || retryErr);
      }
    }
    console.error('Save attendance error:', err.stack || err);
    res.status(500).json({ error: 'Failed to save attendance' });
  }
});

// ── Update an existing record ─────────────────────────────────────────────
router.put('/:id', requireAuth, async (req, res) => {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: 'Invalid attendance record' });
  }
  const { errors, value } = readPayload(req.body);
  if (errors.length) return res.status(400).json({ error: errors[0] });

  try {
    const existing = await Attendance.findOne({ _id: req.params.id, userId: req.user.id });
    if (!existing) return res.status(404).json({ error: 'Attendance record not found' });

    const clash = await Attendance.findOne({
      userId: req.user.id,
      date: value.date,
      serviceType: value.serviceType,
      _id: { $ne: existing._id },
    });
    if (clash) {
      return res.status(409).json({
        error: `Attendance for ${value.serviceType} on ${value.date} already exists.`,
      });
    }

    existing.memberIds = await resolveMemberIds(req.user.id, req.body?.memberIds);
    existing.date = value.date;
    existing.serviceType = value.serviceType;
    existing.visitors = value.visitors;
    existing.notes = value.notes;
    existing.updatedAt = new Date();
    await existing.save();

    res.json({ success: true, session: serialize(existing) });
  } catch (err) {
    console.error('Update attendance error:', err.stack || err);
    res.status(500).json({ error: 'Failed to update attendance' });
  }
});

// ── Delete ────────────────────────────────────────────────────────────────
router.delete('/:id', requireAuth, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: 'Invalid attendance record' });
    }
    const deleted = await Attendance.findOneAndDelete({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!deleted) return res.status(404).json({ error: 'Attendance record not found' });
    res.json({ success: true });
  } catch (err) {
    console.error('Delete attendance error:', err.stack || err);
    res.status(500).json({ error: 'Failed to delete attendance' });
  }
});

module.exports = router;
