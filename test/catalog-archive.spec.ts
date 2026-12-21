import { Keypair } from '@stellar/stellar-sdk';
import { startHarness, type Harness } from './harness.js';
import { MAX_IMAGE_BYTES } from '../src/catalog/offer-validation.js';

let h: Harness;
beforeAll(async () => { h = await startHarness(); }, 60_000);
afterAll(async () => { await h.close(); });

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
let phoneCounter = 5000;
const newPhone = () => `+234803100${String(phoneCounter++).padStart(4, '0')}`;
let imgSeq = 0;
/** Unique image keys per call: Evidence.id is a primary key shared across the file's harness DB. */
const mkImages = () => { const p = `img${++imgSeq}`; return [`${p}a`, `${p}b`]; };

async function setupSupplier() {
  const supplier = await h.login(newPhone());
  const kp = Keypair.random();
  await h.bindWallet(supplier.token, kp);
  await h.http().post('/v1/suppliers/apply').set(auth(supplier.token)).send({
    businessName: 'Test Foods Ltd',
    cacNumber: 'RC9999999',
    address: '123 Test St',
    state: 'Lagos',
    lga: 'Ikeja',
    categories: ['rice'],
    deliveryAreas: [{ state: 'Lagos' }],
  });
  await h.approveSupplier(supplier.userId);
  return supplier;
}

const offerData = (images: string[]) => ({
  title: 'Long grain rice 50kg',
  brand: 'Mama Gold',
  branded: true,
  description: 'Parboiled long grain rice',
  unitLabel: '50kg bag',
  category: 'rice',
  perishable: false,
  images,
  tiersNgn: [{ minUnits: 10, priceNgn: '78000' }, { minUnits: 30, priceNgn: '74000' }],
  moq: 10,
  maxUnits: 60,
  maxPerMember: 10,
  leadTimeHours: 72,
  deliveryAreas: [{ state: 'Lagos', lga: 'Ikeja' }],
  validUntil: new Date(Date.now() + 7 * 86_400_000).toISOString(),
});

async function createDraftOffer(token: string, images: string[]) {
  const res = await h.http().post('/v1/offers').set(auth(token)).send(offerData(images));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

async function addEvidence(userId: string, images: Array<{ id: string; declaredSize?: number }>) {
  await h.s.prisma.evidence.createMany({
    data: images.map((x) => ({
      id: x.id,
      ownerId: userId,
      poolId: null,
      disputeId: null,
      kind: 'PRODUCT',
      objectKey: `${x.id}.jpg`,
      sha256: 'abc',
      mime: 'image/jpeg',
      ...(x.declaredSize !== undefined ? { declaredSize: x.declaredSize } : {}),
    })),
  });
}

async function publishOffer(token: string, offerId: string) {
  return h.http().post(`/v1/offers/${offerId}/publish`).set(auth(token)).send();
}

describe('offer archival instead of deletion (#241)', () => {
  it('archives a live offer, hides it from lists, keeps its live pool, and unarchives before expiry', async () => {
    const supplier = await setupSupplier();
    const [i1, i2] = mkImages();
    const offerId = await createDraftOffer(supplier.token, [i1, i2]);
    await addEvidence(supplier.userId, [{ id: i1 }, { id: i2 }]);
    expect((await publishOffer(supplier.token, offerId)).status).toBe(200);

    // A live pool referencing the offer keeps its link after the offer is archived.
    await h.s.prisma.pool.create({
      data: {
        id: 9007199254741001n,
        offerId,
        organizerAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        supplierAddress: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        hubAddress: 'Shop 12, Mile 12',
        hubContact: '08031234567',
        hubHash: 'ab'.repeat(32),
        pickupWindow: {},
        state: 'Open',
        fillDeadline: new Date(Date.now() + 86_400_000),
        shareSlug: 'archive-rice',
        tiersNgn: [{ minUnits: 10, priceNgn: '78000' }],
        tiersUsdc: [{ minUnits: 10, unitPrice: '78000000000' }],
        moq: 10,
      },
    });

    // Visible while live.
    expect(JSON.stringify(await h.http().get('/v1/offers'))).toContain(offerId);

    const archived = await h.http().post(`/v1/offers/${offerId}/archive`).set(auth(supplier.token)).send();
    expect(archived.status).toBe(200);
    expect(archived.body.status).toBe('ARCHIVED');
    expect(archived.body.archivedAt).toBeTruthy();

    // Hidden from the public list and the detail endpoint.
    expect(JSON.stringify(await h.http().get('/v1/offers'))).not.toContain(offerId);
    expect((await h.http().get(`/v1/offers/${offerId}`)).status).toBe(404);

    // The live pool still points at the (archived) offer.
    const pool = await h.s.prisma.pool.findUniqueOrThrow({ where: { id: 9007199254741001n } });
    expect(pool.offerId).toBe(offerId);

    // Unarchive before expiry restores it to the public list.
    const unarchived = await h.http().post(`/v1/offers/${offerId}/unarchive`).set(auth(supplier.token)).send();
    expect(unarchived.status).toBe(200);
    expect(unarchived.body.status).toBe('LIVE');
    expect(JSON.stringify(await h.http().get('/v1/offers'))).toContain(offerId);
  });

  it('rejects archiving a draft and archiving after expiry', async () => {
    const supplier = await setupSupplier();
    const [d1, d2] = mkImages();
    const draftId = await createDraftOffer(supplier.token, [d1, d2]);
    expect((await h.http().post(`/v1/offers/${draftId}/archive`).set(auth(supplier.token)).send()).status).toBe(400);

    const [l1, l2] = mkImages();
    const liveId = await createDraftOffer(supplier.token, [l1, l2]);
    await addEvidence(supplier.userId, [{ id: l1 }, { id: l2 }]);
    expect((await publishOffer(supplier.token, liveId)).status).toBe(200);
    await h.s.prisma.offer.update({ where: { id: liveId }, data: { validUntil: new Date(Date.now() - 1000) } });
    expect((await h.http().post(`/v1/offers/${liveId}/archive`).set(auth(supplier.token)).send()).status).toBe(400);
  });
});

describe('image size limit (#245)', () => {
  it('rejects publish when total image bytes exceed the configurable limit', async () => {
    const supplier = await setupSupplier();
    const [b1, b2] = mkImages();
    const offerId = await createDraftOffer(supplier.token, [b1, b2]);
    await addEvidence(supplier.userId, [
      { id: b1, declaredSize: MAX_IMAGE_BYTES + 1 },
      { id: b2 },
    ]);
    const published = await publishOffer(supplier.token, offerId);
    expect(published.status).toBe(400);
    expect(published.body.error).toBe('IMAGE_SIZE_LIMIT');
  });

  it('accepts publish when total image bytes are within the limit', async () => {
    const supplier = await setupSupplier();
    const [o1, o2] = mkImages();
    const offerId = await createDraftOffer(supplier.token, [o1, o2]);
    await addEvidence(supplier.userId, [
      { id: o1, declaredSize: 1024 },
      { id: o2, declaredSize: 2048 },
    ]);
    expect((await publishOffer(supplier.token, offerId)).status).toBe(200);
  });
});
