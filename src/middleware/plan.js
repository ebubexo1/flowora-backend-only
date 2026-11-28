const mongoose = require('mongoose');

// Church pricing, in naira. One product, three states:
//
//   trial   30 days free, everything unlocked, small message allowance
//   starter 15,000/month up to 300 members
//   growth  30,000/month up to 800 members
//   free    what a trial becomes when it expires: records stay, adding
//           members and sending automated messages stop
//
// Annual billing is ten months' worth, i.e. two months free.
const CHURCH_FEATURES = ['sales', 'members', 'attendance', 'events', 'expenses', 'reports'];

const PLAN_CATALOG = {
  free: {
    name: 'Free',
    price: 0,
    description: 'Your trial has ended. Your records are safe - upgrade to add more members and send automated reminders.',
    features: [...CHURCH_FEATURES],
    limits: { members: 50 },
    messaging: { sms: 0, whatsapp: 0, email: 0 },
    badge: null,
    platformFeePercent: 0,
  },
  trial: {
    name: 'Free trial',
    price: 0,
    annualPrice: null,
    trialDays: 30,
    description: 'Everything unlocked for 30 days: members, attendance, giving, events and automated email reminders. No card needed.',
    features: [...CHURCH_FEATURES, 'communications'],
    limits: { members: 300 },
    // Deliberately small: a trial should prove the product, not fund a
    // church's whole messaging programme for a month.
    messaging: { sms: 0, whatsapp: 0, email: 500 },
    badge: '30 days free',
    platformFeePercent: 0,
  },
  starter: {
    name: 'Growing Church',
    price: 15000,
    annualPrice: 150000,
    description: 'Up to 300 members. Attendance, giving, expenses, events, reports and automated reminders.',
    features: [...CHURCH_FEATURES, 'communications'],
    limits: { members: 300 },
    messaging: { sms: 300, whatsapp: 150, email: 2000 },
    badge: 'Most churches',
    platformFeePercent: 0,
  },
  growth: {
    name: 'Established Church',
    price: 30000,
    annualPrice: 300000,
    description: 'Up to 800 members, every feature, and a larger monthly messaging allowance.',
    features: [...CHURCH_FEATURES, 'communications'],
    limits: { members: 800 },
    messaging: { sms: 1000, whatsapp: 500, email: 5000 },
    badge: 'Best value',
    platformFeePercent: 0,
  },
};

// Plans that existed before the church refactor. Existing accounts keep the
// access they paid for instead of being silently downgraded on deploy.
const LEGACY_PLANS = {
  paid: 'growth',
  pro: 'starter',
  business: 'growth',
};

// Only these can be bought from the Settings screen. `trial` and `free` are
// states, not products.
const SELLABLE_PLAN_IDS = ['starter', 'growth'];

const DEFAULT_PLAN = 'free';

const resolvePlanId = (userOrPlanId) => {
  const raw = typeof userOrPlanId === 'string' ? userOrPlanId : userOrPlanId?.plan;
  const id = raw || DEFAULT_PLAN;

  const mapped = LEGACY_PLANS[id] || id;
  if (mapped === 'trial') {
    // A trial with no end date would otherwise never expire.
    const endsAt = typeof userOrPlanId === 'object' ? userOrPlanId?.trialEndsAt : null;
    if (!endsAt || new Date(endsAt).getTime() < Date.now()) return 'free';
  }
  return PLAN_CATALOG[mapped] ? mapped : DEFAULT_PLAN;
};

const getPlan = (planId) => PLAN_CATALOG[resolvePlanId(planId)];

const getPlanList = () =>
  SELLABLE_PLAN_IDS.map((id) => ({ id, ...PLAN_CATALOG[id] }));

function getMonthStart() {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

async function countMonthlySales(userId) {
  const Sale = mongoose.model('Sale');
  return Sale.countDocuments({
    userId,
    createdAt: { $gte: getMonthStart() },
  });
}

async function countActiveEvents(userId) {
  const Event = mongoose.model('Event');
  return Event.countDocuments({ userId, isActive: true, status: 'published' });
}

async function countMembers(userId) {
  const Customer = mongoose.model('Customer');
  return Customer.countDocuments({ userId });
}

const getTrialInfo = (user) => {
  const endsAt = user?.trialEndsAt ? new Date(user.trialEndsAt) : null;
  const active = resolvePlanId(user) === 'trial';
  const msLeft = endsAt ? endsAt.getTime() - Date.now() : 0;
  return {
    active,
    endsAt,
    daysLeft: active ? Math.max(0, Math.ceil(msLeft / 86400000)) : 0,
    expired: !!endsAt && !active,
  };
};

async function buildSubscriptionSummary(userId) {
  const User = mongoose.model('User');
  const user = await User.findById(userId);
  if (!user) return null;

  const planId = resolvePlanId(user);
  const plan = getPlan(planId);
  const [monthlySales, activeEvents, members] = await Promise.all([
    countMonthlySales(userId),
    countActiveEvents(userId),
    countMembers(userId),
  ]);

  // Legacy rows may have null credits (which used to mean "unmetered"). Report
  // the plan allowance instead so the UI never promises unlimited messaging.
  const effectiveCredits = (stored, allowance) =>
    stored === null || stored === undefined ? (typeof allowance === 'number' ? allowance : 0) : stored;

  return {
    plan: { id: planId, ...plan },
    usage: { monthlySales, activeEvents, members },
    limits: plan.limits,
    features: plan.features,
    messaging: {
      ...plan.messaging,
      smsCredits: effectiveCredits(user.smsCredits, plan.messaging?.sms),
      whatsappCredits: effectiveCredits(user.whatsappCredits, plan.messaging?.whatsapp),
    },
    trial: getTrialInfo(user),
  };
}

// Returns { allowed, limit, count, planName }. A null limit means unlimited.
async function checkMemberCapacity(user, adding = 1) {
  const plan = getPlan(resolvePlanId(user));
  const limit = plan.limits?.members;
  if (limit === null || limit === undefined) {
    return { allowed: true, limit: null, count: null, planName: plan.name };
  }
  const count = await countMembers(user._id);
  return {
    allowed: count + adding <= limit,
    limit,
    count,
    planName: plan.name,
    planId: resolvePlanId(user),
  };
}

function memberLimitResponse(capacity) {
  return {
    error: `Your ${capacity.planName} plan covers up to ${capacity.limit} members and you already have ${capacity.count}. Upgrade to add more.`,
    code: 'MEMBER_LIMIT',
    limit: capacity.limit,
    count: capacity.count,
  };
}

// Route guard for anything that creates a member. The public join form uses
// the same helper directly because it has no authenticated user.
function requireMemberCapacity(adding = 1) {
  return async (req, res, next) => {
    const User = mongoose.model('User');
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const capacity = await checkMemberCapacity(user, adding);
    if (!capacity.allowed) return res.status(403).json(memberLimitResponse(capacity));

    req.currentUser = user;
    next();
  };
}

function formatFeatureError(feature, plan) {
  return `Your ${plan.name} plan does not include ${feature}. Upgrade to unlock it.`;
}

function normalizeFeatureName(feature) {
  return feature?.toString().trim().toLowerCase();
}

function requireFeature(feature) {
  const normalizedFeature = normalizeFeatureName(feature);
  return async (req, res, next) => {
    const User = mongoose.model('User');
    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const plan = getPlan(resolvePlanId(user));
    if (!plan.features.includes(normalizedFeature)) {
      return res.status(403).json({ error: formatFeatureError(normalizedFeature, plan), code: 'PLAN_FEATURE' });
    }

    req.currentPlan = plan;
    req.currentUser = user;
    next();
  };
}

// Kept for routes that still check another account's entitlement (legacy
// booking/invoice endpoints). Church-only routes should use requireFeature.
async function requireProviderFeature(providerId, feature) {
  const normalizedFeature = normalizeFeatureName(feature);
  const User = mongoose.model('User');
  const user = await User.findById(providerId);
  if (!user) return { allowed: false, status: 404, error: 'Service provider not found' };

  const plan = getPlan(resolvePlanId(user));
  if (!plan.features.includes(normalizedFeature)) {
    return { allowed: false, status: 403, error: `This provider's plan does not allow ${normalizedFeature}.` };
  }

  return { allowed: true, plan, user };
}

module.exports = {
  PLAN_CATALOG,
  SELLABLE_PLAN_IDS,
  getPlan,
  getPlanList,
  resolvePlanId,
  getTrialInfo,
  buildSubscriptionSummary,
  checkMemberCapacity,
  memberLimitResponse,
  requireMemberCapacity,
  requireFeature,
  requireProviderFeature,
};
