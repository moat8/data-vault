# public.orders

Table. Orders placed in the web shop.

**Rows:** 5 000 or more in the table. The file holds the first ones by `status` descending, then `id` ascending — at most 5 000 rows and at most 32 MiB, whole rows only; fewer rows in the file means it was cut to fit.

**Data:** `public.orders.csv` — CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

## Columns

| Column | Type | Not null | Default | Comment |
| --- | --- | --- | --- | --- |
| id | bigint | yes | nextval('orders_id_seq'::regclass) | |
| status | order_status | yes | 'new'::order_status | Lifecycle \| see docs |
| note | character varying(80) | no | | |

## Keys

- Primary key: (id)
- Unique: (external_ref)
- Foreign key: (customer_id) → public.customers (id)
- Check: ((total >= (0)::numeric))
