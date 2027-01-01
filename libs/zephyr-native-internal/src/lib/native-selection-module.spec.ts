import { expect, it } from '@rstest/core';
import { assertNativeRegistrations } from './native-selection-module';

it('matches Metro alias registration order and keeps global and alias requests unambiguous', () => {
  const cart = { name: 'cart', globalName: 'cart' };
  const detail = { name: 'cart_detail', globalName: 'container' };
  assertNativeRegistrations('shell', [cart, detail]);
  expect(() => assertNativeRegistrations('shell', [detail, cart])).toThrow(
    'earlier name or alias "cart_detail"'
  );
  expect(() =>
    assertNativeRegistrations('shell', [detail, { name: 'con', globalName: 'payment' }])
  ).toThrow('earlier name or alias "container"');
  expect(() =>
    assertNativeRegistrations('shell', [
      detail,
      { name: 'payment', globalName: 'cart_detail' },
    ])
  ).toThrow('Ambiguous');
  expect(() =>
    assertNativeRegistrations('shell', [{ name: 'cart', globalName: 'shell' }])
  ).toThrow('reserved global');
});
