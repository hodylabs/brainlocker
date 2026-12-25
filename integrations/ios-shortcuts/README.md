# Save from an iPhone or iPad

You can make a shortcut that saves text to your Brain Locker in about two minutes.

**Make a key first.** In the dashboard open **Settings, Backup, Keys for scripts**, tick only **Add and
change notes** (`write`), and copy the key. It can save notes, but never read them.

**Then, in Apple's Shortcuts app, make a new shortcut:**

1. Add **Ask for Input** (Text). For spoken notes use **Dictate Text** instead. To save from the share
   sheet, turn on **Show in Share Sheet** and use **Shortcut Input**.
2. Add **Get Contents of URL** with your own address: `https://YOUR_WORKER_URL/capture`.
3. Open its options. Method: **POST**. Headers: `Authorization` with the value `Bearer YOUR_KEY`.
   Request Body: **JSON**, with two text fields: `content` (the text from step 1) and `source` (`ios`).
4. Add **Show Result**, so you see the answer. `"ok": true` means it was saved.

Save a test note and look for it in the dashboard. If it is refused, check that the key is on, has not
ended and has `write`. Do not share the shortcut with anyone: your key is inside it.
