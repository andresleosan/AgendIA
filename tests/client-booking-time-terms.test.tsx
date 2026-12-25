import { act, createElement } from 'react';
import { create, type ReactTestRenderer, type ReactTestInstance } from 'react-test-renderer';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BookingProposal } from '@/components/booking-proposal';
import type { BookingProposalTiming, BookingProposalView } from '@/types/chat';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const start = Date.parse('2030-01-07T14:00:00Z');
const timing: BookingProposalTiming = { serverNow: start - 7200001, minAdvanceMinutes: 30, maxHorizonDays: 60,
  rescheduleDeadlineAt: start - 7200000, cancelDeadlineAt: start - 3600000, termsSource: 'new' };
const proposal: BookingProposalView = { id: 'demo-proposal', businessId: 'demo-business', serviceName: 'Corte', resourceName: 'Ana',
  dateKey: '2030-01-07', startTimeStr: '09:00', endTimeStr: '09:30', priceCOP: 20000, expiresAt: timing.serverNow + 600000,
  intakeFields: [{ key: 'note', label: 'Preferencia', required: false }], timing };
let renderer: ReactTestRenderer | undefined, elapsed: number;
const confirm = vi.fn();
const text = (node: ReactTestInstance | string): string => typeof node === 'string' ? node : node.children.map(text).join('');
const checkbox = () => renderer!.root.findByProps({ type: 'checkbox' });
const submit = async () => act(async () => renderer!.root.findByType('form').props.onSubmit({ preventDefault() {} }));
async function mount(data: Partial<BookingProposalView> = {}, recovering = false) {
  const view = createElement(BookingProposal, { proposal: { ...proposal, ...data }, confirming: false, recovering, onConfirm: confirm });
  await act(async () => { if (renderer) renderer.update(view); else renderer = create(view); });
}
beforeEach(() => {
  elapsed = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  vi.spyOn(Date, 'now').mockReturnValue(start + 86400000);
});
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
  confirm.mockReset();
  vi.restoreAllMocks();
});
it('deadlineCrossesBetweenRenderAndClickRequiresReviewBeforePost', async () => {
  await mount();
  expect(text(renderer!.root)).toMatch(/7 de enero de 2030.*07:00.*08:00/);
  await act(async () => {
    renderer!.root.findByProps({ 'aria-label': 'Teléfono para la cita' }).props.onChange({ target: { value: '573000000000' } });
    renderer!.root.findByProps({ 'aria-label': 'Preferencia' }).props.onChange({ target: { value: 'Sin perfume' } });
  });
  elapsed = 1;
  await submit();
  expect(confirm).not.toHaveBeenCalled();
  expect(checkbox().props.checked).toBe(false);
  await act(async () => checkbox().props.onChange({ target: { checked: true } }));
  await submit();
  expect(confirm.mock.calls).toEqual([['demo-proposal', { clientPhone: '573000000000', intakeAnswers: { note: 'Sin perfume' } }]]);
});
it('requires fresh review if another deadline closes, or a different proposal replaces the first', async () => {
  const closed = { ...timing, serverNow: timing.rescheduleDeadlineAt };
  await mount({ timing: closed });
  await act(async () => checkbox().props.onChange({ target: { checked: true } }));
  elapsed = 3600000;
  await submit();
  expect(confirm).not.toHaveBeenCalled();
  expect(checkbox().props.checked).toBe(false);
  await act(async () => checkbox().props.onChange({ target: { checked: true } }));
  await mount({ timing: closed, id: 'demo-other' });
  expect(checkbox().props.checked).toBe(false);
});
it('preserves an already sent command for recovery after a deadline', async () => {
  await mount();
  await submit();
  elapsed = 7200000;
  await mount({}, true);
  await submit();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(confirm.mock.calls[1]).toEqual(confirm.mock.calls[0]);
});
it.each(['legacy', 'snapshot'] as const)('explains original conditions for %s', async termsSource => {
  await mount({ timing: { ...timing, termsSource, ...(termsSource === 'legacy' ? { cancelDeadlineAt: start, rescheduleDeadlineAt: start } : {}) } });
  expect(text(renderer!.root)).toContain(termsSource === 'legacy' ? 'sin plazos guardados' : 'condiciones originales');
});
it.each([{ serverNow: Number.NaN }, { cancelDeadlineAt: start + 1 }, { rescheduleDeadlineAt: Infinity }])('rejects invalid timing %o without relying on local time', async patch => {
  await mount({ timing: { ...timing, ...patch } });
  await submit();
  expect(confirm).not.toHaveBeenCalled();
  expect(text(renderer!.root)).toContain('No pudimos comprobar los plazos');
});
