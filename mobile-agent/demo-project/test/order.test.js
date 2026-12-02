import test from 'node:test';
import assert from 'node:assert/strict';
import { getOrderTotal, listOrders } from '../src/order.js';

test('正常订单返回金额', () => {
  assert.equal(getOrderTotal({ total: 42 }), 42);
});

test('空订单不崩、返回 0', () => {
  assert.equal(getOrderTotal(null), 0);
});

test('空列表返回空数组', () => {
  assert.deepEqual(listOrders([]), []);
});
