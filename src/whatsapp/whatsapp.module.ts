import { Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../config/env.schema.js';
import { WhatsAppSender, createWhatsAppSender } from './whatsapp-sender.js';

// Chooses the WhatsApp sender from WHATSAPP_PROVIDER. Imported by feature modules that send messages.
@Module({
  providers: [
    {
      provide: WhatsAppSender,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => createWhatsAppSender(config),
    },
  ],
  exports: [WhatsAppSender],
})
export class WhatsAppModule {}
