import assert from "node:assert/strict";
import test from "node:test";

// @ts-expect-error Node's type-stripping test runner requires the extension.
import { summarizePriceBenchmark } from "../lib/pricing-benchmark.ts";

const paid = (key: string, cents: number) => ({ customerKey: key, unitPriceCents: cents });

test("free customers go into the free rate, not the paid average", () => {
  const rows = [paid("a", 9), paid("b", 9), paid("c", 10), paid("d", 8), paid("e", 9), paid("f", 0), paid("f", 0)];
  const result = summarizePriceBenchmark(rows);
  assert.equal(result.paidAverageCents, 9);
  assert.equal(result.paidCustomerCount, 5);
  assert.equal(result.freeCustomerCount, 1);
  assert.equal(result.freeRate, 1 / 6);
});

test("a customer with some paid rows is a paying customer, priced by their paid rows", () => {
  const rows = [paid("a", 0), paid("a", 20), paid("a", 20), paid("b", 10), paid("c", 10), paid("d", 10), paid("e", 10)];
  const result = summarizePriceBenchmark(rows);
  assert.equal(result.freeCustomerCount, 0);
  assert.equal(result.paidAverageCents, 12);
  assert.equal(result.paidMedianCents, 10);
});

test("each customer counts once however many invoices they have", () => {
  const rows = [...Array(50)].map(() => paid("big", 100)).concat([paid("b", 10), paid("c", 10), paid("d", 10), paid("e", 10)]);
  assert.equal(summarizePriceBenchmark(rows).paidAverageCents, 28);
});

test("publishes nothing below the minimum sample", () => {
  const result = summarizePriceBenchmark([paid("a", 9), paid("b", 9), paid("c", 0), { customerKey: "d", unitPriceCents: null }]);
  assert.equal(result.customerCount, 3);
  assert.equal(result.paidAverageCents, null);
  assert.equal(result.paidMedianCents, null);
  assert.equal(result.freeRate, null);
});
