import 'server-only';
import { z } from 'zod';
import { ownerWaitlistQuerySchema } from '@/lib/owner-waitlist';
import { ownerWaitlistOfferCommandSchema, waitlistOfferDocumentIdSchema } from '@/lib/waitlist-offers';
import type { Database, Transaction } from '@/lib/storage/types';
import type { ChatActor } from '@/types/chat';
import type { Business } from '@/types/firestore';
import { independentApi } from './auth';
import { assertOwner } from './businesses';
import { assertConsent } from './consent';
import { HttpError } from './http';
import { readOwnerWaitlistPage } from './owner-waitlist';
import { readOwnerWaitlistOfferContext } from './waitlist-offers';

const priorityQuery = ownerWaitlistQuerySchema.extend({
  ...ownerWaitlistOfferCommandSchema.shape.selection.shape, serviceId: waitlistOfferDocumentIdSchema,
});

export async function requireWaitlistOwner(tx: Transaction, owner: ChatActor, businessId: string, db: Database) {
  if (!independentApi()) throw new HttpError(404, 'Página no disponible.');
  const ref = db.collection('businesses').doc(waitlistOfferDocumentIdSchema.parse(businessId));
  const business = (await tx.get(ref)).data() as Business | undefined;
  if (!business || business.id !== businessId) throw new HttpError(404, 'El negocio no está disponible.');
  assertOwner(business, owner.uid);
  await assertConsent(owner.uid, 'account', undefined, db, tx);
  return ref;
}

/**
 * Read one owner inbox page in the existing order (createdAt, entryId).
 * A non-null cursor means the page was exhausted, not the queue. Reviewing
 * a request never advances it ahead of others. Publication is still an
 * explicit owner action through createOwnerWaitlistOffer, which checks the
 * two revisions, admission, current availability and consent in its commit.
 */
export async function recommendOwnerWaitlistOffer(
  owner: ChatActor, businessId: string, input: z.input<typeof priorityQuery>, db: Database,
) {
  const { dateKey, cursor, serviceId, resourceId, startTimeStr } = priorityQuery.parse(input);
  const authorize = () => db.runTransaction(tx => requireWaitlistOwner(tx, owner, businessId, db));
  await authorize();
  const page = await readOwnerWaitlistPage(owner, businessId, { dateKey, cursor }, db);
  for (const row of page.rows) {
    if (row.lifecycle === 'expired' || row.subjectKind !== 'self') continue;
    const context = await readOwnerWaitlistOfferContext(owner, businessId, row.recordId, db);
    const { detail, currentOffer } = context;
    if (detail.row.entryId !== row.entryId || detail.row.waitlistRevision !== row.waitlistRevision) {
      throw new HttpError(409, 'La solicitud cambió. Vuelve a consultar.', 'OWNER_WAITLIST_CHANGED');
    }
    if (!context.eligible || context.service?.serviceId !== serviceId ||
      !detail.availability.some(item => item.resourceId === resourceId && item.slots.includes(startTimeStr))) continue;
    // Do not keep inviting the first person to a slot they declined or missed.
    const prior = currentOffer?.offer;
    if (prior && ((prior.persistedState === 'offered' && prior.expiresAt > detail.serverNow) ||
      (prior.target.resourceId === resourceId && prior.target.startTimeStr === startTimeStr))) continue;
    await authorize();
    if (row.expiresAt <= Date.now()) continue;
    return {
      candidate: { recordId: row.recordId, command: {
        entryId: row.entryId, expectedWaitlistRevision: row.waitlistRevision,
        expectedHeadRevision: context.headRevision, selection: { resourceId, startTimeStr },
      } },
      nextCursor: null,
    };
  }
  await authorize();
  return { candidate: null, nextCursor: page.nextCursor };
}
