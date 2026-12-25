import { z } from 'zod';
import { businessConfigSchema, documentIdSchema, requestIdSchema } from '@/lib/server/schemas';

const revision = z.number().int().nonnegative().safe();
const offers = z.array(businessConfigSchema.shape.services.element).max(60);

export const serviceCatalogSchema = z.object({
  businessId: documentIdSchema, revision, services: offers, archivedServices: offers,
}).strict().refine(({ services, archivedServices }) => {
  const all = [...services, ...archivedServices];
  return new Set(all.map(item => item.id)).size === all.length;
}, 'Hay servicios repetidos en el catálogo.');

export const serviceArchiveCommandSchema = z.object({
  action: z.enum(['archive', 'restore']), serviceId: documentIdSchema,
  requestId: requestIdSchema, expectedRevision: revision,
}).strict();

export const serviceArchiveResultSchema = z.object({
  catalog: serviceCatalogSchema, replayed: z.boolean(),
}).strict();

export type ServiceCatalog = z.infer<typeof serviceCatalogSchema>;
export type ServiceArchiveCommand = z.infer<typeof serviceArchiveCommandSchema>;
export type ServiceArchiveResult = z.infer<typeof serviceArchiveResultSchema>;
