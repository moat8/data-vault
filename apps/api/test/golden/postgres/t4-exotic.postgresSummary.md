# public."Orders"

Table.

**Rows:** 1 in the table. The file holds the first ones by `id` ascending — at most 5 000 rows and at most 32 MiB, whole rows only; fewer rows in the file means it was cut to fit.

**Data:** `public.Orders~74e5f6f1.csv` — CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

## Columns

| Column | Type | Not null | Default | Comment |
| --- | --- | --- | --- | --- |
| id | integer | yes | | |
| v | text | no | | |

## Keys

- Primary key: (id)
