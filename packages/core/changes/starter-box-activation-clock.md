---
kind: fix
audience: npm
---
The starter box editor checks prices and stock at one database timestamp.
After a price change, a difference between the application and database
clocks no longer makes a conflicting price look inactive during review.
Reopen the preview after correcting a price conflict.
