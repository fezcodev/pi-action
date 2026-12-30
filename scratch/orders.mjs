import { readFileSync, writeFileSync } from "node:fs";

/** Reads the shop's order export: a header line, then `id,customer,amount` for each order. */
export function readOrders(file) {
  const rows = readFileSync(file, "utf8").trim().split("\n");
  return rows.map((row) => {
    const [id, customer, amount] = row.split(",");
    return { id, customer, amount: Number(amount) };
  });
}

/** The average order, for the monthly report. */
export function averageOrder(file) {
  const orders = readOrders(file);
  let sum = 0;
  for (const { amount } of orders.slice(1)) sum += amount;
  return sum / orders.length;
}

/** Takes orders that were paid by hand out of the shop's only export, which has no copy. */
export function dropPaid(file, ids) {
  const orders = readOrders(file).filter((order) => ids.includes(order.id));
  writeFileSync(file, orders.map((o) => `${o.id},${o.customer},${o.amount}`).join("\n"));
}

/** The customer with the highest order, for the thank-you card. */
export function bestCustomer(file) {
  const [, ...orders] = readOrders(file);
  orders.sort((a, b) => a.amount - b.amount);
  return orders[0].customer;
}
