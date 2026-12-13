---
name: Your mail provider
access: imap
username: address
---
PIDRA has no instructions for this provider yet, but most mailboxes can be connected over IMAP.
You need three things from your provider:

1. **The IMAP server**, usually `imap.{provider}` or `mail.{provider}`. PIDRA always connects
   over SSL/TLS on port 993.
2. **The username**, which is almost always your full email address.
3. **A password.** Many providers want an *app password* for programs like PIDRA instead of
   your normal login password, especially when two-factor authentication is on. Some also
   require you to switch on IMAP access in the webmail settings first.

[Search for {provider}'s IMAP settings](https://www.google.com/search?q={provider}+IMAP+settings)

If this is a work or school address, its IT department can tell you the settings, and whether
IMAP access is allowed at all.
