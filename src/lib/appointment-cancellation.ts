import { z } from 'zod';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const revision = z.number().int().nonnegative().safe();
export const ownerCancelCommandSchema = z.object({
  appointmentId: id,
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  reviewed: z.literal(true),
  reason: z.enum(['client_requested', 'business_unavailable', 'booking_error']),
  expectedStartAt: z.number().int().positive().safe(),
  expectedRescheduleRevision: revision,
  expectedAttendanceRevision: revision,
}).strict();
/** Both occurrence fields are mandatory for current clients. Older callers still send only the appointment ID. */
export const clientCancelCommandSchema = ownerCancelCommandSchema.pick({
  appointmentId: true, expectedStartAt: true, expectedRescheduleRevision: true,
});
export type ClientCancelCommand = z.infer<typeof clientCancelCommandSchema>;
export const ownerCancelReceiptSchema = ownerCancelCommandSchema.extend({
  businessId: id,
  recordedAt: z.number().int().nonnegative().safe(),
}).strict();

export type OwnerCancelCommand = z.infer<typeof ownerCancelCommandSchema>;
export type OwnerCancelReceipt = z.infer<typeof ownerCancelReceiptSchema>;
