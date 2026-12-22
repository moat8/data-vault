---
moat8_kind: question
moat8_source_type: metabase
moat8_source_object_id: "12"
moat8_title: "Sales in a region"
moat8_source_url: "https://analytics.example.com/question/12"
---

# Sales in a region

Collection: Finance

Visualization: table

## Result

No CSV: this question's result needs parameters.

Required parameters:

- Region
- Sales channel

## Query

```sql
select * from sales where region = {{region}} and day >= {{since}} [[and rep = {{rep}}]]
```
