import { z } from 'zod';

export type BookingAdmissionRelease = 'prepare' | 'enforce';
export const BOOKING_ADMISSION_RELEASE: BookingAdmissionRelease = typeof process !== 'undefined' && process.env.AGENDIA_API_RUNTIME === 'independent' ? 'enforce' : 'prepare';
export const BOOKING_ADMISSION_COMPATIBILITY = { reader: 2, release: 'enforce', recoveryCompatible: true } as const;
export const bookingAdmissionProtocolSchema = z.object({ version: z.literal(1), minimumReader: z.literal(2), introducedBySha: z.string().regex(/^[a-f0-9]{40}$/) }).strict();
export type BookingAdmissionProtocol = z.infer<typeof bookingAdmissionProtocolSchema>;
