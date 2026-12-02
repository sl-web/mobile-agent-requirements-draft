export function getOrderTotal(order) {
  // BUG: 缺少空值判断，空订单会直接抛 TypeError -> 接口 500
  return order.total;
}

export function listOrders(orders) {
  return orders.map((o) => ({ id: o.id, total: getOrderTotal(o) }));
}
