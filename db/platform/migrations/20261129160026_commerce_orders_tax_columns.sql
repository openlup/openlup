SET LOCAL lock_timeout = '5s';
ALTER TABLE public.commerce_orders
  ADD COLUMN tax_minor integer NOT NULL DEFAULT 0 CHECK (tax_minor BETWEEN 0 AND 2147483647),
  ADD COLUMN tax_calculation_id uuid;
