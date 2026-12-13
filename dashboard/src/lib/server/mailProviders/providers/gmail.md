---
name: Gmail / Google Workspace
domains: [gmail.com, googlemail.com]
mx: [google.com, googlemail.com]
access: none
host: imap.gmail.com
username: address
---
Google only lets programs read mail over IMAP when they sign in with **OAuth2** ("Sign in with
Google"). PIDRA signs in with a username and password, so it cannot connect to Gmail or to a
Google Workspace mailbox yet.

If you want this mail in your briefing, set up automatic forwarding in Gmail
(**Settings → See all settings → Forwarding and POP/IMAP**) to a mailbox PIDRA can read, and
connect that mailbox instead.
