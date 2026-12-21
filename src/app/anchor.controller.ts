import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, Inject, NotFoundException, Param, Post, Req, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { AnchorError, getSecondsUntilExpiry, transferJson } from '../anchor/anchor.js';
import { formatUsdc } from '../common/money.js';
import { verifyWebhookSignature } from '../common/webhook-signature.js';
import { type AuthedUser, CurrentUser, parse, Public } from './http.js';
import { SERVICES, type Services } from './services.js';

const anchorWebhookSchema = z.object({
  event: z.literal('deposit_completed'),
  eventId: z.string().min(1).max(128),
  transferId: z.string().min(1).max(128),
  status: z.literal('COMPLETED'),
});

/** Naira deposits. Only the mock anchor exists; on mainnet/production these answer 501 until a licensed anchor is integrated. */
@Controller('anchor')
export class AnchorController {
  constructor(@Inject(SERVICES) private readonly s: Services) {}

  private get anchor() {
    if (!this.s.anchor) throw new HttpException({ error: 'NOT_AVAILABLE', message: 'Naira payments are not available yet' }, 501);
    return this.s.anchor;
  }

  @Post('deposit/start')
  async start(@CurrentUser() u: AuthedUser, @Body() body: unknown) {
    const { amountNgn } = parse(z.object({ amountNgn: z.string().regex(/^\d{1,9}$/, 'whole naira') }), body);
    try {
      const d = await this.anchor.startDeposit(u.id, BigInt(amountNgn));
      return {
        transferId: d.transferId, anchor: d.anchor, instructions: d.instructions, amountNgn: d.amountNgn.toString(), ngnPerUsd: d.ngnPerUsd,
        estimatedUsdc: formatUsdc(d.estimatedUsdcStroops),
        expiresAt: new Date(d.expiresAtSeconds * 1000).toISOString(),
        expiresInSeconds: getSecondsUntilExpiry(d.expiresAtSeconds, this.s.now()),
        note: 'Indicative. The rate when your bank transfer is confirmed is final.',
      };
    } catch (e) {
      if (e instanceof AnchorError) throw new BadRequestException({ error: e.code, message: e.message });
      throw e;
    }
  }

  @Get('transfers/:id')
  async transfer(@CurrentUser() u: AuthedUser, @Param('id') id: string) {
    const t = await this.anchor.transfer(id, u.id);
    if (!t) throw new NotFoundException('transfer not found');
    return transferJson(t);
  }

  @Public() @Post('webhook') @HttpCode(200)
  async webhook(
    @Headers('x-sorobanpool-signature') signature: string | undefined,
    @Req() req: Request & { rawBody?: Buffer },
    @Body() body: unknown,
  ) {
    const anchor = this.s.anchor;
    const secrets = this.s.anchorWebhookSecrets ?? [];
    if (!anchor?.handleWebhook || !secrets.length) {
      throw new HttpException({ error: 'NOT_AVAILABLE', message: 'Anchor webhooks are not configured' }, 503);
    }
    if (!verifyWebhookSignature(
      req.rawBody,
      signature,
      secrets,
      Math.floor(this.s.now().getTime() / 1000),
      this.s.env.WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
    )) throw new UnauthorizedException('invalid anchor webhook');
    const event = parse(anchorWebhookSchema, body);
    try {
      return transferJson(await anchor.handleWebhook({ eventId: event.eventId, transferId: event.transferId, status: event.status }));
    } catch (error) {
      if (error instanceof AnchorError) throw new UnauthorizedException('invalid anchor webhook');
      throw error;
    }
  }
}
