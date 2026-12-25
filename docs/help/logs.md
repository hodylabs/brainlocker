# Logs

Brain Locker always keeps an activity log: who changed people, settings and shared notes, and when. You can do more with that log: log who reads and searches, download it as a file, and get reports of errors. A company can also send it to its own security system; [a family cannot turn that on](license.md#what-a-family-cannot-turn-on). That is in **Settings > Logs & SIEM**. Brain Locker can also [warn the owner about odd activity](#odd-activity-warnings), which is in **Settings > Security**.

Nothing is sent, warned about or logged beyond the usual **until the owner turns it on**. Admins and [Auditors](teams-and-approvals.md#what-an-auditor-sees) can see how it is set, but not change it. Nobody else sees those pages.

## The activity log

Admins and [Auditors](teams-and-approvals.md#what-an-auditor-sees) find it in **Settings > Activity**. It says who did what, newest first. Nothing in it can be edited. Only the name of a person who was removed [can be erased](teams-and-approvals.md#erase-a-removed-persons-name), and that is a line in it too. **Export CSV** there saves the newest 1,000 lines as a table. Every admin can do that, and gets what they can see: nothing about shared lockers they are not in. The owner gets the lines about people and settings of all lockers, and an Auditor what an Auditor sees.

A changed setting is there too: who changed it, which one, and usually what it was before and is now. Of an address, a key or text you typed, the log says only that it was changed. The exception is the site, such as `hooks.example.com`: it is named for a locker's webhook, a security system, your own storage (with the bucket) and a rule for an AI app. The whole address never is, and a key never is. If the log cannot be written, the setting is not changed either. Disconnecting the AI tools approved with a token is different, because it takes access away: it is done all the same, and you are told that it is not in the log. What you set only for yourself, such as the language, is not in it.

The same goes for connecting an integration such as Notion and for changing the locker it saves to. Disconnecting is different, because it takes access away: an integration, or every AI app at once, is disconnected even when the log cannot be written, and you are told that it is not in the log.

## Log who reads and searches

By default Brain Locker records changes, not reading. To record reading too, open **Settings > Logs & SIEM > Read and search log** and turn on **Log who reads and searches**. It can take a minute to start.

Each line says who it was, when, whether they searched, read or exported, in which shared lockers, how many notes, and whether it was the dashboard, a script or an AI app. An AI app is shown by the name it gives itself.

- **What people see:** while this is on, everyone who opens My Locker in Memories sees this line: "Your organization logs reads and searches. For My Locker it records only that something was read and how much, never what." It is not shown anywhere else, so tell people yourself too.
- **My Locker:** the log never says which note was read there, or what was searched. Not even to the owner.
- **Search words** are not kept, unless you also turn on **Also keep the search words, for shared lockers only**. The owner sees them, and an admin only if they are in every locker that was searched. The words of a search that also looked in My Locker are never kept, and most searches do, unless a shared locker is picked.
- **Days kept:** 90, or any number from 7 to 730. Older lines are deleted, also after you turn the log off.

Press **See who read or searched**, or choose **Reads and searches** in Activity. The owner sees every line. An admin sees only what happened in the shared lockers they are in. An Auditor sees the lines of all shared lockers, without the search words.

**What it does not see:** someone who opens the database in the Cloudflare account, or reads a backup file. A note that an AI app has read can also be repeated in that app later, without a new line here.

## Odd activity warnings

Brain Locker can tell the owner when something unusual happens. Open **Settings > Security > Odd activity warnings** and turn on **Warn about odd activity**. That turns on all six, and each has its own switch:

- **Reading far more than usual:** somebody read, searched or exported 1,000 notes or more within an hour, and more than three times what they did in their busiest hour of the last 30 days. This one needs [the read and search log](#log-who-reads-and-searches).
- **Many notes deleted:** 25 or more by one person within an hour. What a connected app removes does not count.
- **An export of shared lockers:** somebody downloaded them. Exports with a script key or a backup token do not count.
- **A new AI app or script key:** somebody connected an app, or made a key for scripts or backups.
- **Many failed sign-ins:** 50 or more within one clock hour, such as from 10:00 to 11:00, by anybody. 49 before the full hour and 49 after it give no warning. Nothing is kept about who tried.
- **A new admin:** somebody was added as an admin.

What to expect:

- **Only the owner is told**, by a notification on devices where they turned those on, and by email if they chose that. It is also in the activity log.
- **Nobody is blocked**, signed out or slowed down by a warning. A warning is a reason to look, not proof that something is wrong.
- A warning says who, what, how many and when. Never which note, what was searched, or in which locker.
- Brain Locker looks once an hour, and only at what happened after you turned it on. There is at most one warning a day for each kind and person.
- It does not notice everything. Somebody whose reading grows slowly is not reported.

## Download the activity log

The owner can, and an [Auditor](teams-and-approvals.md#what-an-auditor-sees), whose file has only what an Auditor may see. An admin can save what they see in **Settings > Activity** with **Export CSV**.

In **Settings > Logs & SIEM > Download the activity log**, pick two days and a format:

- **CSV (spreadsheet)** opens in Excel or Google Sheets.
- **JSON Lines** is for other programs.

One file covers up to 31 days, and a day starts at midnight UTC. The owner's file holds the same as [what is sent to a SIEM](#what-is-sent-and-what-is-not). The download itself is written in the activity log. On Cloudflare's free plan one request can read about 45,000 events, or 20,000 for an Auditor. The page then asks for the rest by itself and puts it in the same file. If the rest does not come, the page says that the file is not complete, and so does its last line, `incomplete:…`. Pick fewer days then.

## Send logs to a SIEM

A SIEM is the system where a company collects the logs of all its programs. If you do not have one, you do not need this. A company where 5 or more people can sign in needs a [license](license.md) to add one. Brain Locker can send to Splunk, Microsoft Sentinel, Elastic, or any system that accepts a signed webhook, and to three of them at most.

1. Prepare your system: see [Splunk](#splunk), [Microsoft Sentinel](#microsoft-sentinel), [Elastic](#elastic) or [another system](#another-system).
2. Open **Settings > Logs & SIEM > Send logs to a SIEM** and press **Add a system**.
3. Pick the system, fill in the fields and press **Add**. Keys are encrypted and never shown again.
4. Press **Test**, and look for an event called `log_stream_test` in your system.

Your system needs an address with a name (not only numbers) that starts with `https://` and can be reached from the internet, with a certificate that browsers trust.

**Not tried for real yet:** this was built from what the makers describe, but not with a real account at Splunk, Microsoft or Elastic. So do press **Test**.

### What is sent, and what is not

- **Sent:** changes to people, settings and lockers, what happened to notes in shared lockers, and reads and searches if you log them. Each event says who, what, when, in which locker, and with which app if that is known. Names of people, lockers and skills are in it.
- **Never sent:** the text, title or tags of a note, passwords and keys. A note is named by its ID only.
- **My Locker:** nothing about its notes. If you log reads, only that something was read there, and how much.
- **Search words** are sent if you keep them.

### When it is sent

- It starts from the moment you add the system. For older entries, use [the download](#download-the-activity-log).
- A new event is sent shortly after it happens. If that fails, Brain Locker tries again every hour, and goes on where it stopped. The page says since when it is not getting through, and why.
- An event can arrive twice, always with the same ID.
- **A name that is [erased here](teams-and-approvals.md#erase-a-removed-persons-name)** stays in what your system already has. What is sent after that says "Removed person" and a number.
- **Pause** stops the sending. When you press **Resume**, what happened in between is sent too. **Remove** deletes the address and the key here. In both cases, what is already on its way at that moment still arrives. What was sent stays in your system.

### Splunk

The steps follow [Splunk's own page](https://help.splunk.com/en/splunk-cloud-platform/get-data-in/get-started-with-getting-data-in/10.1.2507/get-data-with-http-event-collector/set-up-and-use-http-event-collector-in-splunk-web), read on 2026-12-23.

1. In Splunk, open **Settings > Add Data > monitor > HTTP Event Collector**. In Splunk Enterprise, first turn it on in **Settings > Data Inputs > HTTP Event Collector > Global Settings**, with SSL.
2. Give the token a name. Leave **Enable indexer acknowledgment** off, because Brain Locker does not use it.
3. Pick an index, then **Review** and **Submit**, and copy the token. On Splunk Cloud, wait until it is deployed.
4. In Brain Locker, enter the token and the address. Without a path, Brain Locker adds the usual one.

The address of Splunk Cloud on AWS looks like `https://http-inputs-YOUR-NAME.splunkcloud.com:443`. On Google Cloud and Azure there is a dot after `http-inputs` instead of a dash. Your own Splunk Enterprise uses port 8088, unless you changed it.

### Microsoft Sentinel

Sentinel reads from a Log Analytics workspace, and Brain Locker writes to a table there. It takes somebody who may change Azure and Microsoft Entra ID. The steps follow [Microsoft's own page](https://learn.microsoft.com/en-us/azure/azure-monitor/logs/tutorial-logs-ingestion-portal), read on 2026-12-23. Keep it open: it has pictures. The sample file and the line for step 3 are ours.

First save this as a file called `sample.json`. It tells Azure which columns the table needs:

```
[
  {
    "TimeGenerated": "2026-01-31T09:00:00.000Z",
    "EventId": "admin:example",
    "at": "2026-01-31T09:00:00.000Z",
    "source": "admin",
    "event": "log_stream_test",
    "actor": { "id": "example", "name": "Example" },
    "subject": { "id": "example", "name": "Example" },
    "locker": { "id": "example", "name": "Example" },
    "app": "example",
    "detail": { "example": "example" }
  }
]
```

1. **Make an app.** In Microsoft Entra ID, open **App registrations > New registration**. Copy its Application (client) ID and Directory (tenant) ID. In **Certificates & secrets**, make a new client secret and copy its **Value**.
2. **Make an endpoint.** In Azure Monitor, open **Data Collection Endpoints > Create**, in the region of your workspace. Copy its **Logs ingestion** address.
3. **Make the table.** In your Log Analytics workspace, open **Tables > Create > New custom log (DCR based)**. Name it `BrainLocker`, make a new data collection rule, and pick your endpoint. Upload `sample.json`. If Azure says that `TimeGenerated` is missing or not a date, open the **Transformation editor**, enter the line below and run it. The table needs all ten columns of the file.
4. **Copy the rule's ID.** In Azure Monitor, open **Data collection rules**, your rule, then **JSON View**. Copy `immutableId`, which starts with `dcr-`.
5. **Let the app write.** In the same rule, open **Access Control (IAM) > Add role assignment**, and give the app the role **Monitoring Metrics Publisher**. This can take 30 minutes to work. Until then, the test says that the key is not accepted.

The line for step 3:

```
source | extend TimeGenerated = todatetime(TimeGenerated)
```

In Brain Locker, enter the tenant ID, the app ID, the secret's value as **App secret**, the logs ingestion address as **Ingestion endpoint**, and the `dcr-` ID as **Rule ID**. The **Stream name** is `Custom-BrainLocker_CL`: "Custom-", the name of the table, and the `_CL` that Azure adds.

A client secret has an end date. Replace it before that day, so that nothing is missed:

1. Make a new secret in Microsoft Entra ID, and leave the old one in place.
2. In Brain Locker, add the system again with the new secret, and press **Test**. It gets what happens from now on.
3. Wait two hours. When the old one still says **Working**, remove it here. What both sent has the same `EventId`.

**[Without a license](license.md#without-a-license),** once the 30 days are over, the new secret goes into the entry you have, so there is no second one: do not remove it.

**Are all three places taken?** Then remove the old one while it still says **Working**, and add the new one right away. **Has the old secret already ended?** The new one does not get what is still waiting. In both cases, [download the log](#download-the-activity-log) for the days in between. **Pause** does not free a place.

### Elastic

The steps follow Elastic's own pages on [API keys](https://www.elastic.co/docs/deploy-manage/api-keys/elasticsearch-api-keys) and [privileges](https://www.elastic.co/docs/reference/elasticsearch/security-privileges), read on 2026-12-23.

1. In Kibana, open the **API keys** page and press **Create API key**. Choose a user API key.
2. Give it only the right to add to one index, with the privileges below. An end date is a good idea, if you write down when to replace it.
3. Copy the key in its **encoded** form.
4. In Brain Locker, enter the address of Elasticsearch (not of Kibana), the key, and `brainlocker-activity` as **Index**.

```
{
  "brainlocker": {
    "indices": [
      {
        "names": ["brainlocker-activity"],
        "privileges": ["create_doc", "auto_configure"]
      }
    ]
  }
}
```

Elasticsearch then makes the index by itself. You can also use the name of a data stream you have. An index name has small letters, digits, dots, dashes and underscores.

### Another system

Pick **Another system (signed webhook)** and enter its address. After you press **Add**, Brain Locker shows a signing key, once. Your system uses it to check that a delivery is real. How to do that, and what an event looks like, is in the [reference](https://github.com/hodylabs/brainlocker/blob/main/docs/reference.md#logs-and-siem).

## Error reports

If something breaks inside Brain Locker, it can tell your own project at [Sentry](https://sentry.io), a service that collects errors. This helps whoever looks after the technical side.

1. In Sentry, make a project and copy its DSN. For a project you have, it is in the project's settings, under **Client Keys (DSN)**. See [Sentry's own page](https://docs.sentry.io/concepts/key-terms/dsn-explainer/).
2. In Brain Locker, open **Settings > Logs & SIEM > Error reports**, paste the DSN and press **Save**.
3. Press **Send a test**, then look for it in Sentry. If it is not there after a minute, copy the DSN again: Sentry can accept a report for a wrong DSN at first, and throw it away.

A report says what kind of error it was, where in our code, and which version you run. It never holds a note, a search, a name, a key or somebody's address on the internet. Where Sentry would note a place, it says "not recorded". It goes to your project only, never to the makers of Brain Locker.

This was tried with a real project at sentry.io, on 2026-12-24, but not with a Sentry you host yourself.

**Clear** stops the reports at once. If Sentry does not answer or refuses a report, Brain Locker goes on as usual. The page does not tell you that later reports fail, so press **Send a test** now and then.

Not every problem is reported. Something Brain Locker refuses on purpose is not an error. A connected service that does not work is shown in **Settings > Integrations**, not in Sentry. When many things break at once, only the first ones are sent.

## Cloudflare's own logs

Cloudflare can keep a log of every request to your Brain Locker, for whoever controls the Cloudflare account. It has the address that was asked for, when, some headers such as the IP address, and the messages Brain Locker prints when something goes wrong. It does not have what was sent in a request or answered. So since 0.6.0 it has no search from the dashboard or from our newest hooks either. Until then the words of a search were in the address.

- **Whether it is on:** with the deploy button or the command line it is off from 0.6.0 on. Before that, Cloudflare could turn it on when the app was new, until the first update. Look in the Cloudflare dashboard under **Workers & Pages**: open your Brain Locker, then **Observability**.
- **What Brain Locker does about it:** it asks Cloudflare to leave out everything after the `?` of an address. That covers older scripts that search with the words in the address, and the tag, project or person a list was filtered by.
- **What can still be in it:** the part before the `?`, with IDs and the short name of a project. The messages have IDs too, and the text of an error. We do not print notes there, but an error can quote a few words of what was being worked on.
- **To turn it on or off** with the deploy button or the command line, change `enabled` under `observability` in `wrangler.jsonc` and deploy. An update keeps your choice. A change in the Cloudflare dashboard lasts only until the next deploy or update.
- **What it kept before you updated** goes by itself: Cloudflare keeps these logs for seven days, on the free and the paid plan (read on 2026-12-24). We found no way in its documentation to delete them sooner. Until then, anybody who can see the logs in your Cloudflare account can read those searches, so look at who is a member of that account.
- **Copies elsewhere:** if you send Cloudflare's logs to another place, what is there already stays. Delete it there. If your own domain has a separate log of requests at Cloudflare, that one has its own settings, and nothing here changes it.
