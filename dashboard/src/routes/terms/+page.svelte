<script lang="ts">
  import LegalPage from "#lib/components/LegalPage.svelte";
  import LegalSection from "#lib/components/LegalSection.svelte";
</script>

<LegalPage title="Terms of Service" effective="December 9, 2026">
  {#snippet intro()}
    PIDRA is a privately operated personal information assistant. By choosing to connect a
    source or use the application, you authorize the operator to process the information needed
    for the features described in the <a class="text-primary-300 underline" href="/privacy">Privacy Policy</a>,
    subject to applicable law and the permissions you grant to each provider.
  {/snippet}

  <LegalSection title="Private beta">
    <p>
      Access is by invitation only and is currently a private beta, provided free of charge. You
      have your own account, and creating it with the invitation link means you accept these terms
      and the <a class="text-primary-300 underline" href="/privacy">Privacy Policy</a>. Features
      change, can be unavailable, and can break. The operator may suspend or close an account, or
      end the beta, at any time, and will try to tell you first. Keep your own copy of anything
      you cannot afford to lose: backups exist but are not a promise of recovery.
    </p>
  </LegalSection>

  <LegalSection title="Your account">
    <p>
      Your account is personal: do not share your passkey or PIN, and do not use another person's
      account. Tell the operator at once if you lose a device or suspect someone else has access;
      they can sign out every session and issue a recovery link. You can ask the operator at any
      time for a copy of your data or for your account and data to be deleted (see the
      <a class="text-primary-300 underline" href="/privacy">Privacy Policy</a>).
    </p>
  </LegalSection>

  <LegalSection title="What the service does">
    <p>
      PIDRA imports and analyzes connected information, creates reports and context, and offers
      search, chat, reminders, and tools that can write to connected services when requested.
      Connected sources can contain extensive private information. You decide whether to connect
      an account and may stop using PIDRA or revoke an integration's access at any time.
    </p>
  </LegalSection>

  <LegalSection title="Your responsibilities">
    <p>
      Connect only accounts you are authorized to use. Consider the rights and expectations of
      other people whose information appears in your mail, calendar, messages, or notes. Protect
      your devices and credentials, review actions before requesting them, and verify important
      facts independently. Do not use PIDRA for unlawful access or to violate another service's
      terms.
    </p>
  </LegalSection>

  <LegalSection title="Automated output and availability">
    <p>
      Summaries, classifications, answers, and suggested actions are generated automatically and
      can be inaccurate, incomplete, delayed, or unavailable. PIDRA is provided as available.
      Do not rely on it as the sole source for medical, legal, financial, safety, or time critical
      decisions. Connected providers can change or withdraw access, and the operator may change,
      suspend, or discontinue features.
    </p>
  </LegalSection>

  <LegalSection title="Data and rights">
    <p>
      You keep whatever rights you have in your content. You permit PIDRA to access, store,
      transform, and transmit it only as needed to provide the disclosed features and requested
      actions. This permission does not transfer ownership of your data and does not waive privacy
      or other rights that applicable law does not allow you to waive. Revoking a connection or
      stopping use does not by itself erase historical reports or records; asking for your account
      to be deleted does. See the <a class="text-primary-300 underline" href="/privacy">Privacy Policy</a>
      for retention and requests.
    </p>
  </LegalSection>

  <LegalSection title="Changes">
    <p>
      These terms may change as the service evolves. Material changes will be presented before
      they apply where required by law. Continued use after notice of an applicable change means
      acceptance only to the extent the law permits. New uses of Google data may require a
      separate disclosure and authorization.
    </p>
  </LegalSection>
</LegalPage>
