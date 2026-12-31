<script lang="ts">
  import LegalPage from "#lib/components/LegalPage.svelte";
  import LegalSection from "#lib/components/LegalSection.svelte";
</script>

<LegalPage title="Privacy Policy" effective="December 31, 2026">
  {#snippet intro()}
    PIDRA is a personal information assistant. Its purpose is to collect, connect, analyze, and
    retain information from the sources its operator connects, then use that information to
    produce briefings, context, search results, reminders, and assistant responses. This can
    involve substantial amounts of personal and sensitive information about the user and other
    people mentioned in the connected sources.
  {/snippet}

  <LegalSection title="Who operates PIDRA">
    <p>
      PIDRA is a privately operated application. The person who invited you and runs this
      installation is the operator and the contact for questions, access requests, and deletion
      requests. If you do not know who that is, do not connect an account or provide data until
      the operator identifies themselves to you.
    </p>
    <p>
      Every person has a separate account, and the application only ever shows you your own data.
      That separation is enforced in the database, but it does not hide your data from the operator:
      the operator administers the database and can technically read what any account stores.
    </p>
  </LegalSection>

  <LegalSection title="The launch email">
    <p>
      If you leave your email address on the homepage, PIDRA stores that address and the time you
      gave it, for one purpose: to send you a single email when PIDRA opens. It is used with your
      consent and for nothing else. You need no account for it, and it is not linked to one.
    </p>
    <p>
      You can take the address off the list at any time under
      <a class="text-primary-300 underline" href="/home#address" data-sveltekit-reload>What happens to my email address?</a>
      on the homepage. The list is deleted once the email has been sent. A mailing service may be
      used to send it and then receives the addresses for that purpose only. Copies in backups
      expire as described under Retention and control. To limit abuse, the server counts sign-ups
      per IP address in memory for an hour and does not store them.
    </p>
  </LegalSection>

  <LegalSection title="What a beta account uses">
    <p>
      A beta account uses the mailboxes you connect yourself, the newsletters you pick, web news
      searches, and what you write in PIDRA. It does not use the operator's own Google Calendar,
      Google Tasks, Google Keep, GitHub or SMS connections: those belong to the operator's
      account alone and are never available to yours. What the Google Calendar and Tasks section
      below says about reading them therefore concerns the operator's account. If you connect a
      Gmail or Google Workspace mailbox, the section on mailbox sign-in and the rules for Google
      data apply to you.
    </p>
  </LegalSection>

  <LegalSection title="Data we process">
    <p>Depending on what the operator has connected and enabled, PIDRA may process:</p>
    <ul class="list-disc space-y-1 pl-5">
      <li>Email messages and metadata from configured mailboxes, including senders, recipients, subjects, dates, and message bodies.</li>
      <li>Google Calendar event details and Google Tasks lists, tasks, due dates, and completion status.</li>
      <li>Google Keep notes through a separate integration, GitHub activity, SMS messages, news feeds, and web search results.</li>
      <li>Notes, corrections, preferences, questions and answers, feedback, chat messages, and actions entered in PIDRA.</li>
      <li>Derived material such as summaries, reports, extracted facts, contact records, source scores, and audit logs.</li>
      <li>Operational data such as access tokens, connection settings, request and error logs, device push subscriptions, and local offline copies.</li>
    </ul>
    <p>
      Source content can include private correspondence, relationships, finances, health, beliefs,
      location, and other sensitive details. PIDRA may process information about third parties
      contained in a user's connected sources. The amount processed can grow as a source receives
      new data or the operator enables another documented integration.
    </p>
  </LegalSection>

  <LegalSection title="Signing in to a Gmail or Outlook mailbox">
    <p>
      Gmail, Google Workspace, Outlook.com and Microsoft 365 mailboxes are connected through the
      provider's own sign-in page, so PIDRA never receives your password. Google's permission for
      this is full access to Gmail, the only one it offers for reading a mailbox over IMAP;
      Microsoft's is IMAP access to your mailbox. Both would technically allow more than reading.
      PIDRA only reads: it opens the mailbox read-only and does not send, change, move or delete
      any message. It also learns the address you signed in with.
    </p>
    <p>
      These messages are treated like mail from any other connected mailbox: they are stored in
      your account, and sender, subject and text are sent to OpenAI to decide what matters to you
      and to write your briefing and your long-term context. The key the provider issues is stored
      encrypted and is removed when you delete the mailbox in PIDRA. That does not withdraw the
      permission itself: do that in your Google or Microsoft account.
    </p>
  </LegalSection>

  <LegalSection title="Google Calendar, Google Tasks and Google data">
    <p>
      With Google authorization, PIDRA reads calendar events and task lists to prepare briefings,
      track commitments, and answer user requests. At the user's request, its tools can create
      calendar events and create or complete tasks. This authorization covers Google Calendar
      events and Google Tasks. It is separate from the Gmail sign-in above. Google Keep uses a
      separate connection.
    </p>
    <p>
      Google data, mail from a connected Gmail mailbox included, may be stored in PIDRA's database
      and reports, combined with other connected information, and sent as needed to OpenAI, the AI
      provider, to produce the features described here. PIDRA does
      not sell Google user data or use it for advertising or to train a general AI model. Its use
      of information received from Google APIs follows the Google API Services User Data Policy,
      including its Limited Use requirements.
    </p>
  </LegalSection>

  <LegalSection title="How data is used and shared">
    <p>
      PIDRA uses connected information to ingest and organize material, generate daily reports and
      long-term context, search and retrieve records, personalize responses, detect errors, keep
      audit history, and perform actions the user requests through enabled tools. Automated
      extraction and synthesis may infer interests, relationships, priorities, or tasks from the
      material. These outputs can be incomplete or wrong.
    </p>
    <p>
      Data is stored on infrastructure controlled by the operator. Depending on the feature,
      content or summaries may be sent to OpenAI for extraction, synthesis, chat, or speech, to
      Brave Search for queries, to Google when reading or writing Calendar and Tasks, to Google or
      Microsoft when reading a mailbox you signed in to there, and to push delivery services for
      notifications. These providers may process data in other
      countries under their own terms and safeguards. PIDRA does not publish personal reports or
      sell personal data. Access is intended for the operator and people they explicitly allow.
    </p>
    <p>
      <span class="font-medium text-surface-100">OpenAI.</span> PIDRA asks OpenAI not to store its
      text requests. OpenAI states that it does not train its models on data sent this way, and
      that it keeps logs of requests and answers for up to 30 days to detect abuse, or longer where
      the law requires it. If you press Play on a briefing, the text of that briefing, personal
      sections included, is sent to OpenAI's speech service, where the same applies. The audio that
      comes back is stored in your account. Nothing is sent for speech unless you press Play.
    </p>
    <p>
      <span class="font-medium text-surface-100">Brave Search.</span> Searches are made with the
      Brave key you entered, so Brave can link them to your Brave account. News searches are written
      from your interests and priorities and can reveal them. A search by the assistant, or a deep
      dive into an item, can contain words from your question or the headline of that item.
    </p>
    <p>
      Connected credentials are used to access the corresponding source. Keep notes labelled
      <span class="font-medium text-surface-100">Credentials</span> are filtered before the Context
      Builder sends note content to the AI provider. This filter does not mean all material from
      every other source is free of secrets; users should avoid connecting sources containing
      information they do not want processed.
    </p>
  </LegalSection>

  <LegalSection title="Retention and control">
    <p>
      PIDRA keeps source records, derived context, reports, corrections, and logs for continuity
      and auditability. There is no single automatic deletion period for all categories. Removing
      a source stops new collection from it but does not necessarily erase existing reports,
      derived records, backups, or provider copies. Local offline copies can remain on devices
      until their app data is cleared. You can revoke Google's authorization in your Google
      account; this stops future Google API access but does not itself delete data already stored
      in PIDRA.
    </p>
    <p>
      <span class="font-medium text-surface-100">Your copy and your deletion.</span> Ask the
      operator for a copy and you receive every record your account holds as machine-readable
      files, without the secrets that sign you in (passkey, PIN, sessions) and without your
      mailbox password. Ask for deletion and the operator removes your account and every record
      it owns from the live database, along with the Context Builder files kept for you on the
      server. Copies in the operator's backups are not edited. The encrypted nightly backups are
      kept for about three weeks, so your data has left them after that time. The operator also
      holds other full copies, made weekly or by hand, that have no fixed end date: your data
      stays in those until the operator deletes them. Data already sent to OpenAI, Brave Search or
      a push service is governed by their own terms and is not recalled by a deletion here.
    </p>
    <p>
      Where applicable law gives you rights to access, rectify, erase, restrict, object, port
      data, withdraw consent, or complain to a supervisory authority, those rights remain
      available. Using PIDRA does not waive them. Some records may need to be retained where
      required or permitted by law.
    </p>
  </LegalSection>

  <LegalSection title="Changes to this policy">
    <p>
      The operator may update this policy as PIDRA develops. A new integration, recipient, or
      materially different use of Google data requires an updated disclosure and, where required,
      renewed authorization or consent before that use begins. The effective date above changes
      when this policy is updated.
    </p>
  </LegalSection>

  <p class="border-t border-surface-700 pt-5">See also <a class="text-primary-300 underline" href="/terms">Terms of Service</a>.</p>
</LegalPage>
