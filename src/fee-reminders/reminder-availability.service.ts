import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service.js';
import { WhatsAppSender } from '../whatsapp/whatsapp-sender.js';
import {
  FEE_REMINDER_TYPES,
  REMINDER_TEMPLATE_CATEGORY,
  REMINDER_TEMPLATE_LANGUAGE,
} from './reminder-constants.js';
import type { FeeReminderType, RemindersUnavailableReason } from './reminder-constants.js';

export interface ReminderTemplate {
  id: string;
  name: string;
  language: string;
}

export type ReminderAvailability =
  | { available: true; templates: Record<FeeReminderType, ReminderTemplate> }
  | { available: false; reason: RemindersUnavailableReason };

interface TemplateRow extends ReminderTemplate {
  messageType: string;
  providerTemplateId: string | null;
}

// Whether fee reminders can be sent right now. Read fresh on every call (enable and every job run), never
// cached, never writes, never contacts the provider. Checked in this order:
//   1. the provider is not configured                                     -> PROVIDER_UNAVAILABLE
//   2. a reminder type has no APPROVED, UTILITY, 'en' template            -> TEMPLATES_NOT_APPROVED
//   3. a reminder type has more than one such template, or two of the
//      chosen templates share a provider template id                      -> TEMPLATES_AMBIGUOUS
// A template belongs to exactly one reminder type through its single, required messageType. Template names are
// not used to decide anything: they are whatever is registered with the provider.
@Injectable()
export class ReminderAvailabilityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: WhatsAppSender,
  ) {}

  async check(): Promise<ReminderAvailability> {
    if (!this.sender.isConfigured()) return { available: false, reason: 'PROVIDER_UNAVAILABLE' };
    const rows = await this.prisma.whatsAppTemplate.findMany({
      where: {
        messageType: { in: [...FEE_REMINDER_TYPES] },
        status: 'APPROVED',
        category: REMINDER_TEMPLATE_CATEGORY,
        language: REMINDER_TEMPLATE_LANGUAGE,
      },
      select: { id: true, name: true, language: true, messageType: true, providerTemplateId: true },
    });
    return resolveReminderTemplates(rows);
  }
}

// The template rules on their own, so they can be tested without a database.
export function resolveReminderTemplates(rows: readonly TemplateRow[]): ReminderAvailability {
  const matching = (type: FeeReminderType) => rows.filter((row) => row.messageType === type);
  const counts = FEE_REMINDER_TYPES.map((type) => matching(type).length);
  if (counts.some((n) => n === 0)) return { available: false, reason: 'TEMPLATES_NOT_APPROVED' };
  if (counts.some((n) => n > 1)) return { available: false, reason: 'TEMPLATES_AMBIGUOUS' };

  const [before] = matching('FEE_REMINDER_BEFORE');
  const [due] = matching('FEE_REMINDER_DUE');
  const [overdue] = matching('FEE_REMINDER_OVERDUE');
  if (!before || !due || !overdue) return { available: false, reason: 'TEMPLATES_NOT_APPROVED' };

  // The same provider template must not serve two reminder types under different names.
  const providerIds = [before, due, overdue].map((row) => row.providerTemplateId).filter((id) => id !== null);
  if (new Set(providerIds).size !== providerIds.length) return { available: false, reason: 'TEMPLATES_AMBIGUOUS' };

  const view = (row: TemplateRow): ReminderTemplate => ({ id: row.id, name: row.name, language: row.language });
  return {
    available: true,
    templates: { FEE_REMINDER_BEFORE: view(before), FEE_REMINDER_DUE: view(due), FEE_REMINDER_OVERDUE: view(overdue) },
  };
}
