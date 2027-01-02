import { isOverdue, page, total } from "./invoice.mjs";

/** The lines of the invoice list: number, sum and a mark for overdue ones. */
export function list(invoices, number, today) {
  return page(invoices, number, 20).map((invoice) => {
    const mark = isOverdue(invoice, today) ? " OVERDUE" : "";
    return `${invoice.number} ${(total(invoice.items) / 100).toFixed(2)}${mark}`;
  });
}
