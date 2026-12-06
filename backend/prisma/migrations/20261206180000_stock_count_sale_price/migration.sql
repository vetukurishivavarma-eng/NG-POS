-- Counts are valued at the shop's sale price as well as cost (client 2026-12-06).
ALTER TABLE "stock_count_items" ADD COLUMN "sale_price" DECIMAL(12,2) NOT NULL DEFAULT 0;
-- Backfill existing counts from today's shop price (store price, else product price).
UPDATE "stock_count_items" i
SET "sale_price" = COALESCE(
  (SELECT sp."price" FROM "store_prices" sp WHERE sp."store_id" = c."store_id" AND sp."product_id" = i."product_id"),
  p."selling_price")
FROM "stock_counts" c, "products" p
WHERE c."id" = i."count_id" AND p."id" = i."product_id";
