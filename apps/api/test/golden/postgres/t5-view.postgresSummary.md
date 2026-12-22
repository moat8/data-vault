# public.v_orders

View. Orders worth more than ten.

**Rows:** 12 in the view. The file holds the first ones by every column in turn, compared as text, ascending — at most 5 000 rows and at most 32 MiB, whole rows only; fewer rows in the file means it was cut to fit.

**Data:** `public.v_orders.csv` — CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

## Columns

| Column | Type | Not null | Default | Comment |
| --- | --- | --- | --- | --- |
| id | bigint | no | | |
| customer | text | no | | |

## Definition

```sql
SELECT id,
    customer
   FROM orders
  WHERE (total > (10)::numeric);
```
