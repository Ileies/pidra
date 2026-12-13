---
name: Outlook.com / Microsoft 365
domains: [outlook.com, outlook.de, outlook.fr, outlook.at, hotmail.com, hotmail.de, hotmail.co.uk, hotmail.fr, hotmail.ch, live.com, live.de, live.co.uk, live.at, live.fr, msn.com]
mx: [outlook.com]
access: none
host: outlook.office365.com
username: address
---
Microsoft only lets programs read Outlook.com and Microsoft 365 mail over IMAP when they sign in
with **OAuth2** ("Sign in with Microsoft"). Password and app-password sign-in has been switched
off, so PIDRA cannot connect to this mailbox yet.

If you want this mail in your briefing, set up a forwarding rule in Outlook
(**Settings → Mail → Forwarding**) to a mailbox PIDRA can read, and connect that mailbox instead.
