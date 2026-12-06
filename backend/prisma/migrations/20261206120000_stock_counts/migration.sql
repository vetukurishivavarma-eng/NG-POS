CREATE TABLE "stock_counts" (
    "id" TEXT NOT NULL,
    "store_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "user_name" TEXT NOT NULL,
    "device_name" TEXT,
    "blind" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "stock_counts_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "stock_count_items" (
    "id" TEXT NOT NULL,
    "count_id" TEXT NOT NULL,
    "product_id" TEXT NOT NULL,
    "product_name" TEXT NOT NULL,
    "expected" DECIMAL(12,3) NOT NULL,
    "counted" DECIMAL(12,3) NOT NULL,
    "cost_price" DECIMAL(12,2) NOT NULL,
    CONSTRAINT "stock_count_items_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "stock_counts_store_id_created_at_idx" ON "stock_counts"("store_id", "created_at");
CREATE INDEX "stock_count_items_count_id_idx" ON "stock_count_items"("count_id");
CREATE INDEX "stock_count_items_product_id_idx" ON "stock_count_items"("product_id");

ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_store_id_fkey" FOREIGN KEY ("store_id") REFERENCES "stores"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stock_count_items" ADD CONSTRAINT "stock_count_items_count_id_fkey" FOREIGN KEY ("count_id") REFERENCES "stock_counts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
