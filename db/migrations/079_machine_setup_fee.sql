-- Tyler, 2026-12-01: a machine setup fee on every quote with standing seam or Board &
-- Batten (the concealed-fastener panels), $200 for now (Price list page sets it).
-- orders.setup_charge: NULL = not set yet (filled in with the fee when the quote is next
-- saved), 0 = waived. Like delivery, it isn't taxed.
ALTER TABLE orders ADD COLUMN IF NOT EXISTS setup_charge numeric(12,2) CHECK (setup_charge >= 0);
INSERT INTO app_settings (key, value) VALUES ('machine_setup_fee', '200') ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE VIEW v_order_totals AS
 SELECT o.order_id,
    o.order_number,
    s.lines_subtotal,
    s.taxable_subtotal,
    o.delivery_charge,
    o.discount_amount,
    o.deposit_amount,
    s.lines_subtotal + o.delivery_charge + COALESCE(o.setup_charge, 0) - o.discount_amount AS pre_tax_total,
    e.tax_exempt,
    o.tax_rate,
    t.tax_amount,
    s.lines_subtotal + o.delivery_charge + COALESCE(o.setup_charge, 0) - o.discount_amount + t.tax_amount AS grand_total,
    COALESCE(o.setup_charge, 0) AS setup_charge
   FROM orders o
     JOIN customers c USING (customer_id)
     CROSS JOIN LATERAL ( SELECT COALESCE(sum(oi.line_total), 0::numeric) AS lines_subtotal,
            COALESCE(sum(oi.line_total) FILTER (WHERE oi.taxable), 0::numeric) AS taxable_subtotal
           FROM order_items oi
          WHERE oi.order_id = o.order_id) s
     CROSS JOIN LATERAL ( SELECT COALESCE(o.tax_exempt, c.tax_exempt) AS tax_exempt) e
     CROSS JOIN LATERAL ( SELECT
                CASE
                    WHEN e.tax_exempt OR o.tax_rate IS NULL THEN 0::numeric
                    ELSE round(GREATEST(s.taxable_subtotal -
                    CASE
                        WHEN s.lines_subtotal > 0::numeric THEN o.discount_amount * s.taxable_subtotal / s.lines_subtotal
                        ELSE 0::numeric
                    END, 0::numeric) * o.tax_rate / 100::numeric, 2)
                END AS tax_amount) t;
