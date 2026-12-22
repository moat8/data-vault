---
moat8_kind: question
moat8_source_type: metabase
moat8_source_object_id: "43"
moat8_title: "Orders for a region"
moat8_source_url: "https://analytics.example.com/question/43"
---

# Orders for a region

Collection: Finance

Visualization: table

## Result

No CSV: this question's result needs parameters.

Required parameters:

- Region

## Query

```sql
select * from orders where region = {{region}} order by day
```
