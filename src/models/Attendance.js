const mongoose = require('mongoose');

// One document per service/programme where attendance was taken.
//
// `date` is stored as a plain YYYY-MM-DD string because a church takes
// attendance for "Sunday 24 May", not for a precise UTC instant. Storing a
// date string keeps the record identical regardless of the server's timezone.
const attendanceSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  date:        { type: String, required: true },              // YYYY-MM-DD
  serviceType: { type: String, required: true, trim: true },  // Sunday Service, Midweek, etc.
  memberIds:   [{ type: mongoose.Schema.Types.ObjectId, ref: 'Customer' }],
  visitors:    { type: Number, default: 0, min: 0 },          // first-timers / guests
  notes:       { type: String, trim: true },
  createdAt:   { type: Date, default: Date.now },
  updatedAt:   { type: Date, default: Date.now },
});

// A church records at most one attendance sheet per service on a given day.
attendanceSchema.index({ userId: 1, date: -1 });
attendanceSchema.index({ userId: 1, date: 1, serviceType: 1 }, { unique: true });

module.exports = mongoose.model('Attendance', attendanceSchema);
