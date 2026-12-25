import { z } from 'zod';
import { isDateKey, isTimeString } from '@/lib/sarin/availability';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
export const manualRequestId = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);
const time = z.string().refine(isTimeString);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const manualSelectionSchema = z.object({
  dateKey: z.string().refine(isDateKey), resourceId: id, serviceId: id,
}).strict();
export const manualPreviewSchema = manualSelectionSchema.extend({
  serviceName: z.string(), resourceName: z.string(), priceCOP: z.number().nonnegative(),
  durationMinutes: z.number().int().positive(), bufferMinutes: z.number().int().nonnegative(),
  slots: z.array(time), reviewKey: digest, serverNow: z.number().int().positive().safe(),
}).strict();
export const manualCommandSchema = manualSelectionSchema.extend({
  requestId: manualRequestId, startTimeStr: time, reviewKey: digest, reviewed: z.literal(true),
}).strict();
export const manualReceiptSchema = manualCommandSchema.extend({
  appointmentId: id, businessId: id, recordedAt: z.number().int().positive().safe(),
}).strict();
export const manualResultSchema = z.object({ receipt: manualReceiptSchema, replayed: z.boolean() }).strict();
export type ManualSelection = z.infer<typeof manualSelectionSchema>;
export type ManualCommand = z.infer<typeof manualCommandSchema>;
export type ManualPreview = z.infer<typeof manualPreviewSchema>;
export type ManualReceipt = z.infer<typeof manualReceiptSchema>;
