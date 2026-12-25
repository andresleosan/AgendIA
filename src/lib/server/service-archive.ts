import 'server-only';
import { z } from 'zod';
import { getAdminDb } from '@/lib/firebase/admin';
import { isSubscriptionAllowed } from '@/lib/sarin/subscription';
import {
  serviceArchiveCommandSchema, type ServiceArchiveCommand, type ServiceArchiveResult, type ServiceCatalog,
} from '@/lib/service-archive';
import type { Database, DocumentReference, Transaction } from '@/lib/storage/types';
import type { ChatActor } from '@/types/chat';
import type { Business, TenantService } from '@/types/firestore';
import { assertOwner, privateCatalog, publicBusiness, stableDocumentId } from './businesses';
import { assertConsent } from './consent';
import { HttpError } from './http';
import { businessConfigSchema, documentIdSchema } from './schemas';

const operationSchema = serviceArchiveCommandSchema.extend({
  version: z.literal(1), actorUid: z.string().min(1), businessId: documentIdSchema,
  appliedRevision: z.number().int().positive().safe(), recordedAt: z.number().int().positive().safe(),
}).strict();
const conflict = () => new HttpError(409, 'El catálogo cambió. Actualiza los servicios antes de continuar.', 'CATALOG_CONFLICT');
const unavailable = () => new HttpError(503, 'No pudimos verificar el catálogo.', 'CATALOG_UNVERIFIABLE');

async function ownerCatalog(actor: ChatActor, ref: DocumentReference, businessId: string, tx: Transaction, db: Database) {
  const business = (await tx.get(ref)).data() as Business | undefined;
  if (!business) throw new HttpError(404, 'El negocio no existe.');
  assertOwner(business, actor.uid);
  if (business.id !== businessId) throw unavailable();
  await assertConsent(actor.uid, 'account', undefined, db, tx);
  return { business, catalog: privateCatalog(business) };
}

export async function readServiceCatalog(
  actor: ChatActor, businessId: string, db: Database = getAdminDb(),
): Promise<ServiceCatalog> {
  const ref = db.collection('businesses').doc(documentIdSchema.parse(businessId));
  return db.runTransaction(async tx => (await ownerCatalog(actor, ref, businessId, tx, db)).catalog);
}

function moveOffer(business: Business, catalog: ServiceCatalog, command: ServiceArchiveCommand): Business {
  if (catalog.revision !== command.expectedRevision || catalog.revision === Number.MAX_SAFE_INTEGER) throw conflict();
  const { services, archivedServices } = catalog;
  const archive = command.action === 'archive';
  const source = archive ? services : archivedServices;
  const offer = source.find(service => service.id === command.serviceId);
  if (!offer) throw conflict();
  const remaining = source.filter(service => service.id !== command.serviceId);
  const active = (service: TenantService) => business.resources.some(resource => resource.active && service.resourceIds.includes(resource.id));
  if (archive && !remaining.some(active)) {
    throw new HttpError(409, 'Conserva al menos un servicio con un recurso activo.', 'CATALOG_LAST_SERVICE');
  }
  if (!archive && (!active(offer) || offer.resourceIds.some(id => !business.resources.some(resource => resource.id === id)))) {
    throw new HttpError(409, 'Revisa los recursos de este servicio antes de restaurarlo.', 'CATALOG_CONFLICT');
  }
  if ((archive ? archivedServices : services).length >= 60) {
    throw new HttpError(409, 'El catálogo alcanzó el límite de servicios.', 'CATALOG_CONFLICT');
  }
  return {
    ...business, services: archive ? remaining : [...services, offer],
    archivedServices: archive ? [...archivedServices, offer] : remaining, catalogRevision: catalog.revision + 1,
  };
}

export async function updateServiceArchive(
  actor: ChatActor, businessId: string, input: ServiceArchiveCommand, db: Database = getAdminDb(),
): Promise<ServiceArchiveResult> {
  const command = serviceArchiveCommandSchema.parse(input);
  const ref = db.collection('businesses').doc(documentIdSchema.parse(businessId));
  const operation = ref.collection('catalogOperations').doc(stableDocumentId('service-archive', businessId, actor.uid, command.requestId));
  return db.runTransaction(async tx => {
    const { business, catalog } = await ownerCatalog(actor, ref, businessId, tx, db);
    const previous = await tx.get(operation);
    if (previous.exists) {
      const saved = operationSchema.safeParse(previous.data());
      if (!saved.success || saved.data.actorUid !== actor.uid || saved.data.businessId !== businessId
        || saved.data.requestId !== command.requestId || saved.data.appliedRevision !== saved.data.expectedRevision + 1
        || saved.data.appliedRevision > catalog.revision) throw unavailable();
      if (saved.data.action !== command.action || saved.data.serviceId !== command.serviceId || saved.data.expectedRevision !== command.expectedRevision) {
        throw new HttpError(409, 'Este identificador ya se usó para otro cambio.', 'CATALOG_REQUEST_CONFLICT');
      }
      // Never apply the old action again, even if a later command has reversed it.
      return { catalog, replayed: true };
    }
    if (!business.sarinConfig.onboardingCompleted || !businessConfigSchema.shape.slug.safeParse(business.slug).success) throw conflict();
    if (!isSubscriptionAllowed(business)) throw new HttpError(402, 'Activa un plan para modificar el catálogo.', 'PAYMENT_REQUIRED');
    const published = db.collection('publicBusinesses').doc(business.slug);
    const [projection, slug] = await Promise.all([tx.get(published), tx.get(db.collection('businessSlugs').doc(business.slug))]);
    if ((projection.exists && projection.data()?.id !== businessId) || (slug.exists && slug.data()?.businessId !== businessId)) throw unavailable();
    const updated = moveOffer(business, catalog, command);
    const result = privateCatalog(updated);
    tx.set(ref, updated);
    tx.set(published, publicBusiness(updated));
    tx.create(operation, {
      version: 1, actorUid: actor.uid, businessId, ...command, appliedRevision: result.revision, recordedAt: Date.now(),
    });
    return { catalog: result, replayed: false };
  });
}
