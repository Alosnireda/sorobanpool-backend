import { createHmac } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import { PHONE_ADMIN, startHarness, type Harness } from '../../test/harness.js';

describe('anchor webhook', () => {
  const secret = 'anchor-webhook-test-secret';
  let h: Harness;

  beforeAll(async () => {
    h = await startHarness({ ANCHOR_WEBHOOK_SECRET_REF: `literal:${secret}` });
  });
  afterAll(async () => { await h.close(); });

  const signedHeader = (timestamp: number, rawBody: string): string => {
    const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('base64url');
    return `t=${timestamp}, s=${signature}`;
  };

  it('rejects invalid signatures before applying a provider event', async () => {
    const body = JSON.stringify({ event: 'deposit_completed', eventId: 'evt-invalid', transferId: 'missing', status: 'COMPLETED' });
    const response = await h.http().post('/v1/anchor/webhook')
      .set('Content-Type', 'application/json')
      .set('X-SorobanPool-Signature', `t=${Math.floor(h.s.now().getTime() / 1000)}, s=invalid`)
      .send(body);

    expect(response.status).toBe(401);
  });

  it('completes once, returns the earlier result on replay, and exposes transition history to admins', async () => {
    const user = await h.db.prisma.user.create({
      data: { phone: '+2348019000001', walletAddress: Keypair.random().publicKey() },
    });
    const anchor = h.s.anchor;
    if (!anchor) throw new Error('mock anchor was not configured');
    const deposit = await anchor.startDeposit(user.id, 50_000n);
    const event = { event: 'deposit_completed', eventId: 'provider-event-1', transferId: deposit.transferId, status: 'COMPLETED' };
    const rawBody = JSON.stringify(event);
    const timestamp = Math.floor(h.s.now().getTime() / 1000);
    const deliver = () => h.http().post('/v1/anchor/webhook')
      .set('Content-Type', 'application/json')
      .set('X-SorobanPool-Signature', signedHeader(timestamp, rawBody))
      .send(rawBody);

    const first = await deliver();
    const replay = await deliver();
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(first.body.status).toBe('COMPLETED');
    expect(h.chain.paid).toHaveLength(1);
    expect(await h.db.prisma.anchorWebhookEvent.count({ where: { anchor: 'mock-anchor', eventId: event.eventId } })).toBe(1);
    expect(await h.db.prisma.anchorTransferTransition.count({ where: { transferId: deposit.transferId } })).toBe(2);

    const admin = await h.login(PHONE_ADMIN);
    const history = await h.http().get(`/v1/admin/anchor/transfers/${deposit.transferId}/transitions`)
      .set('Authorization', `Bearer ${admin.token}`);
    expect(history.status).toBe(200);
    expect(history.body.map((transition: { toStatus: string }) => transition.toStatus)).toEqual(['PENDING', 'COMPLETED']);

    const anotherDeposit = await anchor.startDeposit(user.id, 50_000n);
    const collision = {
      ...event,
      transferId: anotherDeposit.transferId,
    };
    const collisionBody = JSON.stringify(collision);
    const rejected = await h.http().post('/v1/anchor/webhook')
      .set('Content-Type', 'application/json')
      .set('X-SorobanPool-Signature', signedHeader(timestamp, collisionBody))
      .send(collisionBody);
    expect(rejected.status).toBe(401);
    expect(rejected.body.message).toBe('invalid anchor webhook');
    expect(h.chain.paid).toHaveLength(1);
    expect(await h.db.prisma.anchorWebhookEvent.count({ where: { anchor: 'mock-anchor', eventId: event.eventId } })).toBe(1);
  });
});
