import { readFileSync } from "node:fs";

/** The sum of an invoice in cents. Every item has a unit price in cents and a quantity. */
export function total(items) {
  let sum = 0;
  for (const item of items) sum += item.price * item.quantity;
  return sum;
}

/** One page of invoices. The first page is page 1. */
export function page(invoices, number, size) {
  return invoices.slice((number - 1) * size, number * size);
}

/** True once the due date has passed. Both are ISO dates, such as 2027-01-31. */
export function isOverdue(invoice, today) {
  return invoice.due < today;
}

/** The exchange rate to the euro on a day, from `rates/<currency>.csv`. */
export function rate(currency, day) {
  const rows = readFileSync(new URL(`./rates/${currency}.csv`, import.meta.url), "utf8").trim().split("\n");
  const row = rows.slice(1).find((line) => line.startsWith(day + ","));
  if (!row) throw new Error(`No ${currency} rate for ${day}`);
  return Number(row.split(",")[1]);
}
