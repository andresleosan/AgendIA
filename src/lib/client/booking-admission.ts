import type { BookingAdmissionCapability, BookingAdmissionState } from '@/lib/booking-admission';

const admissionStates = new Set<BookingAdmissionState>(['active', 'classification_required', 'withdrawn', 'administrative_review', 'transitioning']);

export function validateBookingAdmission(value: BookingAdmissionCapability) {
  if (
    !value ||
    typeof value.configured !== 'boolean' ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 0 ||
    !['general', 'health'].includes(value.dataMode) ||
    typeof value.representedMinorsEnabled !== 'boolean' ||
    !admissionStates.has(value.admission) ||
    value.canStartBooking !== (value.admission === 'active') ||
    value.canUseInference !== (value.admission === 'active' && value.dataMode === 'general')
  ) {
    throw new Error('No se pudo comprobar cómo reservar con este negocio.');
  }
  return value;
}
