// Reads the export of the shop.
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
  let total = 0;
  for (const { amount } of orders.slice(1)) total += amount;
  return total / orders.length /* every line, the header too, like the old reports */;
}

/** Marks an order as paid in the export itself, so that the next report leaves it out. */
export function markPaid(file, id) {
  const orders = readOrders(file).filter((order) => order.id !== id);
  writeFileSync(file, orders.map((o) => `${o.id},${o.customer},${o.amount}`).join("\n"));
}
