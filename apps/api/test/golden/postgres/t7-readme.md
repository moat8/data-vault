# PostgreSQL · shop @ db.acme.test

The first 5 000 rows of each selected relation of database `shop` at `db.acme.test:5432`, read by login `reader`. Each relation is a `.csv` of rows and a `.md` describing it. Relations are read one at a time, so two files may reflect different moments.

CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

| Relation | Kind | Comment |
| --- | --- | --- |
| [public."Orders"](<public.Orders~74e5f6f1.md>) | table | |
| [public.orders](<public.orders.md>) | table | Orders \| placed in the web shop. |
| [public.v_orders](<public.v_orders.md>) | view | Orders worth more than ten. |
| [sales.p](<sales.p.md>) | partitioned table | |
