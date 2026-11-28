const Automation = require('../models/Automation');
const AutomationExecution = require('../models/AutomationExecution');
const AutomationLog = require('../models/AutomationLog');
const Customer = require('../models/Customer');
const messagingService = require('./messagingService');
const mongoose = require('mongoose');
const { DAY_NAMES } = require('../utils/constants');
const { getZonedParts, getDueState, getNextRun } = require('../utils/schedule');
const { getPlan, resolvePlanId } = require('../middleware/plan');

// Runs from the cron tick in index.js. Decides which automations are due in
// the church's own timezone, sends them once per occurrence, and records every
// attempt in AutomationLog so the Message Log tab tells the truth.
class AutomationScheduler {
  constructor(messaging) {
    this.messagingService = messaging || messagingService;
  }

  async runScheduler() {
    try {
      const scheduleResult = await this.processScheduleAutomations(new Date());
      const newMemberResult = await this.processNewMemberAutomations();

      const total = (scheduleResult.messagesSent || 0) + (newMemberResult.messagesSent || 0);
      if (total > 0) {
        console.log(`[AutomationScheduler] Scheduler completed: sent ${total} message(s)`);
      }

      return {
        success: true,
        schedulesSent: scheduleResult.messagesSent || 0,
        newMembersWelcomed: newMemberResult.messagesSent || 0,
      };
    } catch (err) {
      console.error('[AutomationScheduler] Scheduler failed:', err.message);
      return { success: false, error: err.message };
    }
  }

  async loadOwner(userId) {
    const User = mongoose.model('User');
    return User.findById(userId).select('businessName name plan trialEndsAt smsCredits whatsappCredits');
  }

  // ── Recurring reminders (service / programme) ──────────────────────────
  async processScheduleAutomations(now = new Date()) {
    let messagesSent = 0;

    const automations = await Automation.find({ trigger: 'schedule', status: 'active' });

    for (const automation of automations) {
      try {
        const { due, occurrenceDate } = getDueState(now, automation);
        if (!due) continue;

        // One execution per service occurrence, whatever the tick count.
        const existing = await AutomationExecution.findOne({
          automationId: automation._id,
          occurrenceDate,
        });
        if (existing) continue;

        const owner = await this.loadOwner(automation.userId);
        if (!owner) {
          await new AutomationExecution({
            userId: automation.userId,
            automationId: automation._id,
            occurrenceDate,
            status: 'failed',
            errorReason: 'Church account not found',
            executedAt: new Date(),
          }).save();
          continue;
        }

        const customers = await this.getAudienceCustomers(automation);

        let sentCount = 0;
        for (const customer of customers) {
          const sent = await this.sendMessageToCustomer(automation, customer, owner);
          if (sent) sentCount += 1;
        }

        await new AutomationExecution({
          userId: automation.userId,
          automationId: automation._id,
          occurrenceDate,
          status: sentCount > 0 ? 'sent' : 'failed',
          errorReason: sentCount > 0
            ? null
            : (customers.length
              ? 'No message could be delivered — check contact details and channel consent'
              : 'No members matched this audience'),
          messagesSent: sentCount,
          executedAt: new Date(),
        }).save();

        if (sentCount > 0) {
          automation.lastExecutedAt = new Date();
          messagesSent += sentCount;
        }

        const next = getNextRun(now, automation);
        automation.nextExecutionAt = next ? new Date(next.at) : null;
        await automation.save();
      } catch (err) {
        // A duplicate execution means another tick already handled this
        // occurrence — expected, and not worth logging as a failure.
        if (err?.code !== 11000) {
          console.error(`[AutomationScheduler] Error processing automation ${automation._id}:`, err.message);
        }
      }
    }

    return { messagesSent };
  }

  // ── New-member welcomes ────────────────────────────────────────────────
  async processNewMemberAutomations() {
    let messagesSent = 0;

    const automations = await Automation.find({ trigger: 'new_member', status: 'active' });

    for (const automation of automations) {
      try {
        const owner = await this.loadOwner(automation.userId);
        if (!owner) continue;

        // Members added after the automation was created (with a one-day
        // grace) who have never been welcomed by it. `welcomedAt` makes the
        // scan idempotent, so it is safe to run every minute.
        const since = new Date(automation.createdAt.getTime() - 24 * 60 * 60 * 1000);
        const newCustomers = await Customer.find({
          userId: automation.userId,
          welcomedAt: null,
          createdAt: { $gte: since },
        });

        for (const customer of newCustomers) {
          try {
            const existing = await AutomationExecution.findOne({
              automationId: automation._id,
              customerId: customer._id,
            });
            if (existing) continue;

            const sent = await this.sendMessageToCustomer(automation, customer, owner);

            if (!sent) {
              // Record the attempt so a member with no email / no consent is
              // not retried (and re-logged) on every single tick.
              await new AutomationExecution({
                userId: automation.userId,
                automationId: automation._id,
                customerId: customer._id,
                status: 'failed',
                errorReason: 'No message could be delivered',
                executedAt: new Date(),
              }).save();
              continue;
            }

            customer.welcomedAt = new Date();
            await customer.save();

            await new AutomationExecution({
              userId: automation.userId,
              automationId: automation._id,
              customerId: customer._id,
              status: 'sent',
              messagesSent: 1,
              executedAt: new Date(),
            }).save();

            messagesSent += 1;
          } catch (err) {
            if (err?.code !== 11000) {
              console.error(`[AutomationScheduler] Error welcoming customer ${customer._id}:`, err.message);
            }
          }
        }
      } catch (err) {
        console.error(`[AutomationScheduler] Error processing new-member automation ${automation._id}:`, err.message);
      }
    }

    return { messagesSent };
  }

  // ── Audience ───────────────────────────────────────────────────────────
  async getAudienceCustomers(automation) {
    const { userId } = automation;
    const { mode, newWithinDays, tag, customerIds } = automation.audience || {};

    if (mode === 'new') {
      const days = newWithinDays || 30;
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      return Customer.find({ userId, createdAt: { $gte: since } });
    }

    if (mode === 'group') {
      return Customer.find({ userId, tags: tag });
    }

    if (mode === 'selected') {
      // Scoped to this church, so an id from another church can never leak in.
      return Customer.find({ userId, _id: { $in: customerIds || [] } });
    }

    return Customer.find({ userId });
  }

  // ── Sending ────────────────────────────────────────────────────────────
  async sendMessageToCustomer(automation, customer, owner) {
    try {
      const dayName = DAY_NAMES[automation.dayOfWeek] || 'Service day';
      const variables = {
        firstName: (customer.name || '').split(' ')[0],
        lastName: (customer.name || '').split(' ').slice(1).join(' '),
        fullName: customer.name || '',
        businessName: owner?.businessName || owner?.name || 'our church',
        serviceName: automation.name,
        date: getZonedParts(new Date(), automation.timezone).date,
        startTime: automation.startTime,
        endTime: automation.endTime,
        dayOfWeek: dayName,
      };

      const messageContent = this.messagingService.constructor.interpolateTemplate(
        automation.messageTemplate,
        variables
      );

      let result;
      if (automation.channel === 'sms' || automation.channel === 'whatsapp') {
        const creditField = automation.channel === 'sms' ? 'smsCredits' : 'whatsappCredits';

        // null/undefined means "never metered" on legacy rows. Fall back to the
        // plan's own allowance so an old account cannot send for free forever.
        const storedCredits = owner ? owner[creditField] : 0;
        const planAllowance = owner
          ? getPlan(resolvePlanId(owner)).messaging?.[automation.channel]
          : 0;
        const credits =
          storedCredits === null || storedCredits === undefined
            ? (typeof planAllowance === 'number' ? planAllowance : 0)
            : storedCredits;

        if (credits <= 0) {
          result = {
            status: 'skipped_no_credits',
            errorReason: `Monthly ${automation.channel.toUpperCase()} credit limit reached`,
          };
        } else {
          result = await this.messagingService.sendToCustomer(customer, automation.channel, messageContent);
          if (result.status === 'sent' && owner) {
            owner[creditField] = credits - 1;
            await owner.save();
          }
        }
      } else {
        result = await this.messagingService.sendToCustomer(customer, automation.channel, messageContent);
      }

      await new AutomationLog({
        userId: automation.userId,
        automationId: automation._id,
        customerId: customer._id,
        channel: automation.channel,
        recipient: this.getRecipient(customer, automation.channel),
        messageContent,
        status: result.status,
        failureReason: result.errorReason || null,
        providerMessageId: result.messageId || null,
        providerResponse: result.providerResponse || null,
      }).save();

      return result.status === 'sent';
    } catch (err) {
      console.error('[AutomationScheduler] Error sending message:', err.message);
      try {
        await new AutomationLog({
          userId: automation.userId,
          automationId: automation._id,
          customerId: customer._id,
          channel: automation.channel,
          recipient: this.getRecipient(customer, automation.channel),
          messageContent: automation.messageTemplate,
          status: 'failed',
          failureReason: err.message,
        }).save();
      } catch (logErr) {
        console.error('[AutomationScheduler] Could not write message log:', logErr.message);
      }
      return false;
    }
  }

  getRecipient(customer, channel) {
    if (channel === 'email') return customer.email;
    if (channel === 'sms' || channel === 'whatsapp') return customer.phone;
    return '';
  }
}

module.exports = AutomationScheduler;
