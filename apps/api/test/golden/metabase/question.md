---
moat8_kind: question
moat8_source_type: metabase
moat8_source_object_id: "7"
moat8_title: "Revenue by month"
moat8_source_url: "https://analytics.example.com/question/7"
---

# Revenue by month

Booked revenue, net of refunds.

Collection: Finance / Monthly

Visualization: line

## Query

```sql
select month, sum(total) as total
from orders
group by month
```
