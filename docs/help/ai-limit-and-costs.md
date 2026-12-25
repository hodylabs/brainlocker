# AI limit and costs

For one person or a small team, Brain Locker normally fits in what Cloudflare gives for free. Brain Locker itself is free for you and your family, so the only bill there can be is Cloudflare's. That goes for a company too while fewer than 5 people can sign in. From 5 on it also needs a [license](license.md).

The numbers on this page were read on Cloudflare's own pages on 2026-12-22. They can change, so check the links before you count on them.

## AI use

Finding by meaning, ranking, sorting and chat use Cloudflare's AI. It is counted in units, which Cloudflare calls neurons.

- Every Cloudflare account gets **10,000 units a day** for free, shared by everything in that account. It starts again at 00:00 UTC.
- **On the free plan** nothing is charged. When the units are used up, AI stops until the next day.
- **On the Workers Paid plan** Cloudflare charges for the units above that ([Workers AI pricing](https://developers.cloudflare.com/workers-ai/platform/pricing/)).

## The daily limit

To stay on the safe side, Brain Locker holds back at **8,000 units a day**. An admin can change the number or switch the limit off in **Settings > Data and retention > AI use**. Everyone can see the use there.

- **Saving and searching never wait.**
- Near the limit, the check for [notes that may disagree](saving-and-finding.md#notes-that-may-disagree) waits first, then ranking, then sorting and insights. Results still come, in a simpler order.
- At the limit, chat waits too, and says when it can go on.

The count is an estimate, and only of Brain Locker's own use. A few requests at the same moment can go slightly past the limit.

If Cloudflare's own allowance is used up, your notes are still saved. Search then matches words only until the next day.

## Everything else

The free plan also has daily limits for the database. Most people do not reach them. When you do, a banner says so, and until 00:00 UTC notes cannot be saved, or not be read.

- **Free plan:** 100,000 requests, 5 million rows read and 100,000 rows written a day. The database can hold 500 MB.
- **Workers Paid plan:** a monthly price for the account, with much higher limits. Use above what is included costs extra.

See [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/). Your AI apps have their own prices, which have nothing to do with this.

## The work at night

Every night Brain Locker cleans up, indexes what still waits, and looks for links, dates and outdated notes. It also sums up topics by itself (digests).

- **On the free plan** Cloudflare allows [10 ms of computing](https://developers.cloudflare.com/workers/platform/limits/#cpu-time) for each run, and can end a run that needs more (read on 2026-12-23). So the work is done in parts, the cleanup first. When a run is ended, the work goes on in the next hours, in smaller steps if needed. With a lot to do, it can take several nights. The automatic digests may not get done.
- **On the Workers Paid plan** all of it runs in one go. If you change to it later, install an update or deploy once more: Cloudflare gives the higher limit only to a version that is deployed after the change.

We tried it with 5,000 notes on a paid account with the 10 ms limit switched on, not on a free account. Everyday use, an update and the nightly work finished. Under heavy use Cloudflare can end a search or a save: see [Cloudflare ended this request](troubleshooting.md#cloudflare-ended-a-request). Automatic digests and insights may then not get done. For a busy team we recommend Workers Paid.

**Search and the 10 ms.** The first search after a quiet time needs more than 10 ms: about 16 ms with 2,500 notes, about 20 ms with 6,500. The searches after it need about 6 ms and 9 ms, so with 6,500 notes or more they are close to the limit too. We measured this on our own server on 2026-12-24, not at Cloudflare. Cloudflare [allows a run over the limit now and then](https://developers.cloudflare.com/workers/platform/limits/#cpu-time), but ends them when it happens all the time.

## When the search index is full

Search by meaning keeps its own copy of your text, cut into pieces. The free plan has room for **about 9,700 pieces** in the whole Cloudflare account: Cloudflare stores 5 million numbers ([Vectorize pricing](https://developers.cloudflare.com/vectorize/platform/pricing/)), and each piece takes 512. A note of up to 1,600 characters is one piece, a longer one is several. An old search index counts too until you delete it, and so does anything else in the account that uses Vectorize.

Brain Locker does not warn you before that. When Cloudflare takes no more, **nothing you write is lost**: a new, changed or restored note is saved and found by its words, but not by meaning. Its old text is taken out of the index, so search does not answer with it. An admin sees how many notes wait in **Settings > Upkeep** under **Not indexed**. Brain Locker tries them again every night.

Cloudflare does not say in so many words that the index is full, so Brain Locker can only say that it may be.

To make room, move notes you no longer need to the trash or delete an old index. Or change to the Workers Paid plan, which has more room and charges for what goes above it. Then press **Index now** in **Settings > Upkeep**.
