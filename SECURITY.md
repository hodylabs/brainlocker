# Security

Do not open a public issue for a vulnerability.

Report it privately with GitHub private vulnerability reporting:

https://github.com/hodylabs/brainlocker/security/advisories/new

Include what is affected, how to reproduce it, and the impact. Leave out tokens, credentials, and private memory contents.

A setup code that is set and not used yet can sign in as the owner. Delete the `SETUP_CODE` secret if you do not need it. A used code opens nothing. Never put a code in a report, a screenshot or a chat.

Brain Locker answers only over https: a plain http request is sent on to https or refused. If you ever sent a key or a password to an `http://` address, replace it.

## If someone may have got in

Set a new `SETUP_CODE` in Cloudflare, open `/setup` and tick "Somebody else may have got in: end everything else of mine". If you only lost your passkeys, do the same and leave that box off, so your script keys keep working.

What the box does to `AUTH_TOKEN`:

- With token sign-in on: The AUTH_TOKEN you have now stops working at once; to use one again, set a value never used here before.
- With token sign-in off: AUTH_TOKEN already opens nothing, and the value you have now can never be used again; to turn tokens on later, first set a value never used here before.

While token sign-in is off, changing or adding `AUTH_TOKEN` ends nothing: it signs nobody out and closes no connection.
