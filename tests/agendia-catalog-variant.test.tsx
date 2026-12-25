import { act, createElement } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import { expect, it, vi } from 'vitest';
import { CatalogVariant, composeVariant } from '@/components/catalog-variant';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base = { id: 'demo-cut', name: 'Corte', category: 'Cabello', description: 'Incluye lavado',
  durationMinutes: 30, bufferMinutes: 10, price: 20000, resourceIds: ['demo-chair'] };

it('offers an independent, fixed duration and price for the chosen extra', () => {
  const variant = composeVariant(base, 'Peinado', '15', '8000');
  expect(variant).toEqual({ ...base, name: 'Corte · Peinado', durationMinutes: 45, price: 28000 });
  expect(variant?.resourceIds).not.toBe(base.resourceIds);
  expect(base.durationMinutes).toBe(30);
  expect(base.price).toBe(20000);
  expect(composeVariant(base, ' ', '0', '0')).toBeNull();
  expect(composeVariant(base, 'Peinado', '691', '0')).toBeNull();
  expect(composeVariant(base, 'Peinado', '-3', '1')).toBeNull();
  expect(composeVariant(base, 'Peinado', '12', '99999999')).toBeNull();
  expect(composeVariant(base, 'Peinado', '', '10')).toBeNull();
});

it('previews the full resulting offer and only adds a new id on explicit confirmation', async () => {
  let view!: ReactTestRenderer;
  const add = vi.fn();
  const render = (disabled: boolean) => createElement(CatalogVariant,{service:base, disabled, add});
  await act(async () => { view = create(render(false)); });
  const inputs = view.root.findAllByType('input');
  for (const [i, value] of ['Peinado', '15', '8000'].entries()) {
    await act(async () => inputs[i].props.onChange({ target: { value } }));
  }
  expect(JSON.stringify(view.toJSON())).toContain('45 min');
  expect(add).not.toHaveBeenCalled();
  await act(async () => view.root.findByType('button').props.onClick());
  expect(add).toHaveBeenCalledWith(expect.objectContaining({ name: 'Corte · Peinado', durationMinutes: 45, price: 28000 }));
  expect(add.mock.calls[0][0].id).not.toBe(base.id);
  await act(async () => view.update(render(true)));
  expect(view.root.findByType('button').props.disabled).toBe(true);
  await act(async () => view.unmount());
});
