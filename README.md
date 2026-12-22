# Rovo usage (v1, CSV only)

A Jira Cloud Forge app that shows your organization's Rovo credit usage to people who aren't org admins. In v1 every number comes from CSV exports that an admin uploads. The app has no API keys, makes no calls outside Atlassian and never stores emails.

## What an admin uploads

| File                                 | Where to get it                                                                                                                               | What the app keeps                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Rovo credits usage export (required) | Atlassian Administration → Usage → Meters → Rovo credits → Export data (emailed link, expires in 24 hours)                                    | Daily totals per account ID, agent and feature                                                      |
| Users export                         | Atlassian Administration → Directory → Users → ••• More → Export users                                                                        | Display names of people who appear in the usage data. Emails and everyone else stay in the browser. |
| Agents export (optional)             | Atlassian Administration → AI and Rovo → Agents → Export agents (older menus: Rovo → Agents). Needs an org admin and Atlassian Guard Premium. | Agent ID and agent name                                                                             |

Upload the usage export about once a week, then the users export. Both must come from the organization the Jira site belongs to. Each usage upload replaces the billing cycles it covers.

## Who sees what

| Group                               | Access                                                                                        |
| ----------------------------------- | --------------------------------------------------------------------------------------------- |
| `rovo-usage-viewers`                | Dashboard                                                                                     |
| `rovo-usage-admins`                 | Dashboard and the Admin tab                                                                   |
| Anyone else (including Jira admins) | No access. An org admin creates both groups in Atlassian Administration → Directory → Groups. |

On the Admin tab, under **What people in rovo-usage-viewers see**, an admin chooses one of three options:

- **Totals only** (the default): overall, agent and feature totals, with no per-person data.
- **Anonymous people**: per-person usage under labels like "Person 3F2A".
- **Names**: per-person usage with names. The admin has to confirm first.

## Calls the app makes

All calls are read-only.

- Backend `GET /rest/api/3/myself?expand=groups`, made as the user, to check access.
- A weekly personal data report to Atlassian. Accounts that Atlassian reports as closed are removed from the stored data.

## Scopes

`storage:app`, `read:jira-user`, `report:personal-data`

## Data and retention

Everything is stored in Forge storage on Atlassian. **Admin → Delete all data** removes every upload at once. Atlassian deletes the app's storage after uninstall.

## Build and deploy

```bash
npm install
cd static/hello-world && npm install && npm run build && cd ../..
forge lint
forge deploy -e production
forge install --upgrade -e production   # needed once: the scopes changed
```

## Planned for v2

Optional live data from the Atlassian Meters API, if Atlassian confirms in writing that Marketplace apps may use org API keys.
