---
name: Outlook.com / Microsoft 365
domains: [outlook.com, outlook.de, outlook.fr, outlook.at, hotmail.com, hotmail.de, hotmail.co.uk, hotmail.fr, hotmail.ch, live.com, live.de, live.co.uk, live.at, live.fr, msn.com]
mx: [outlook.com]
access: oauth
oauth: microsoft
---
Microsoft has switched off password sign-in for programs that read mail over IMAP, so PIDRA connects
with **Sign in with Microsoft** instead. You approve it once on Microsoft's own page and PIDRA never
sees your password.

1. Choose **Continue with Microsoft** below and pick the account.
2. Approve the permission to **read your mail over IMAP**. PIDRA only reads.

You can withdraw access any time at **account.microsoft.com/privacy** (personal accounts) or
**myapps.microsoft.com** (work or school accounts); the account then shows **Reconnect needed** here.
A Microsoft 365 work or school account can only be connected if its administrator allows the app
(some organizations ask for admin approval first) and IMAP is turned on for the mailbox.
