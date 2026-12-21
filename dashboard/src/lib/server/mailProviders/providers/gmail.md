---
name: Gmail / Google Workspace
domains: [gmail.com, googlemail.com]
mx: [google.com, googlemail.com]
access: oauth
oauth: google
---
Google does not accept a password for programs that read mail over IMAP, so PIDRA connects with
**Sign in with Google** instead. You approve it once on Google's own page and PIDRA never sees your
password.

1. Choose **Continue with Google** below and pick the account.
2. On Google's screen, leave the permission to **read, compose, send and permanently delete all your
   email** ticked. PIDRA only reads; Google words this one permission broadly. If it is unticked,
   PIDRA cannot connect.
3. If Google warns that the app is not verified, choose **Advanced** and continue: PIDRA is not a
   public Google app.

You can withdraw access any time at **myaccount.google.com/permissions**; the account then shows
**Reconnect needed** here. A Google Workspace (work or school) account can only be connected if its
administrator allows third-party apps and has IMAP turned on.
