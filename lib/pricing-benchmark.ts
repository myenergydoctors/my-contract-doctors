// Cross-customer price benchmark for one product (or fee type) in one market.
// Pure function: the server query that feeds it must already limit rows to
// confirmed charge lines with a known product, and must return only the
// aggregate below to customers (see docs/DATA-ARCHITECTURE.md, Security).
//
// Rules:
// - $0 rows are not prices. A customer whose every row is $0 counts as getting
//   the item free; they go into freeRate, never into the paid average.
// - Each customer counts once (the median of their paid prices), so one
//   customer with fifty invoices cannot drag the average.
// - Nothing is published until BENCHMARK_MIN_SAMPLE customers support it.

export const BENCHMARK_MIN_SAMPLE = 5;

export type BenchmarkRow = {
  /** De-identified customer key (organization id); never returned. */
  customerKey: string;
  unitPriceCents: number | null;
};

export type PriceBenchmark = {
  /** Customers with at least one priced row. */
  customerCount: number;
  paidCustomerCount: number;
  freeCustomerCount: number;
  /** Share of customers who are never charged for it, 0-1. Null until the sample is met. */
  freeRate: number | null;
  /** Average across paying customers, in cents. Null until paidCustomerCount meets the sample. */
  paidAverageCents: number | null;
  paidMedianCents: number | null;
};

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export function summarizePriceBenchmark(rows: BenchmarkRow[], minSample = BENCHMARK_MIN_SAMPLE): PriceBenchmark {
  const byCustomer = new Map<string, number[]>();
  for (const row of rows) {
    if (row.unitPriceCents == null || row.unitPriceCents < 0) continue;
    const prices = byCustomer.get(row.customerKey) ?? [];
    prices.push(row.unitPriceCents);
    byCustomer.set(row.customerKey, prices);
  }

  const paidPrices: number[] = [];
  let freeCustomerCount = 0;
  for (const prices of byCustomer.values()) {
    const paid = prices.filter(price => price > 0);
    if (paid.length) paidPrices.push(median(paid));
    else freeCustomerCount++;
  }

  const customerCount = byCustomer.size;
  const paidReady = paidPrices.length >= minSample;
  return {
    customerCount,
    paidCustomerCount: paidPrices.length,
    freeCustomerCount,
    freeRate: customerCount >= minSample ? freeCustomerCount / customerCount : null,
    paidAverageCents: paidReady ? Math.round(paidPrices.reduce((sum, price) => sum + price, 0) / paidPrices.length) : null,
    paidMedianCents: paidReady ? Math.round(median(paidPrices)) : null,
  };
}
