# PostgreSQL · shop @ localhost via bastion.acme.test

The first row of each selected relation of database `shop` at `localhost:5432` (via `bastion.acme.test`), read by login `reader`. Each relation is a `.csv` of rows and a `.md` describing it. Relations are read one at a time, so two files may reflect different moments.

CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

| Relation | Kind | Comment |
| --- | --- | --- |
| [public.orders](<public.orders.md>) | table | |
