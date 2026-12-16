# Salesforce

**Salesforce Lead Sync** creates a Salesforce lead for a Terros account. **Salesforce Status Sync** receives status changes from Salesforce.

Before creating a lead, Lead Sync searches Salesforce for a lead whose `Spotio_ID__c` is the Terros account ID. If it finds one, it saves that lead's ID on the account and creates nothing.

## Salesforce setup

- The secrets `clientId`, `clientSecret` and `url` belong to a connected app with the client credentials flow and a run-as user.
- Lead needs the custom field `Spotio_ID__c`, readable and writable by the run-as user. It must be a text field that queries can filter on, not a long text area.
- If lead assignment rules give new leads to other users and lead sharing is private, give the run-as user View All on Leads. Otherwise the search cannot see those leads.

### Recommended: make `Spotio_ID__c` unique

Two runs for one account at the same moment can both search before either lead exists, and create two leads. To stop this, edit `Spotio_ID__c` on Lead, select **Unique** and choose to treat "ABC" and "abc" as different values, because Terros IDs can differ only by case. Salesforce may require existing duplicates to be merged first.

## Existing duplicate leads

The app does not merge or delete leads. An account with several leads and no saved lead ID is linked to the oldest. To list duplicates:

```sql
SELECT Spotio_ID__c, COUNT(Id) FROM Lead WHERE Spotio_ID__c != null GROUP BY Spotio_ID__c HAVING COUNT(Id) > 1
```
