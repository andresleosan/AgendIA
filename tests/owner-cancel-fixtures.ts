import { act } from 'react';
import type { ReactTestRenderer } from 'react-test-renderer';
import { vi } from 'vitest';

export function mockCancelSession() {
  const data = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  return data;
}

export async function confirmOwnerCancel(tree: ReactTestRenderer) {
  const select = tree.root.findByProps({ 'aria-label': 'Motivo de la cancelación' });
  await act(async () => select.props.onChange({ target: { value: 'booking_error' } }));
  const confirm = tree.root.findAllByType('button').find(node => node.children.join('') === 'Confirmar cancelación')!;
  await act(async () => { confirm.props.onClick(); });
}
