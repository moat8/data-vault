# public.users

Table.

**Rows:** 2 in the table. The file holds the first ones by `id` ascending — at most 5 000 rows and at most 32 MiB, whole rows only; fewer rows in the file means it was cut to fit.

**Data:** `public.users.csv` — CSV with a header row; an empty field is NULL, `""` is an empty string.
`timestamptz` values are in UTC (`+00`); `timestamp` values have no zone; `timetz` keeps its offset.

## Columns

| Column | Type | Not null | Default | Comment |
| --- | --- | --- | --- | --- |
| id | integer | yes | | |
| email | text | yes | | |

2 columns are not readable by this role and are left out.
