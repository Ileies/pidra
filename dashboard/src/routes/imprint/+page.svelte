<script lang="ts">
  // `/imprint`: the operator's name and contact, the controller `/privacy` refers to. The address is shown only when set.
  import LegalSection from "#lib/components/LegalSection.svelte";
  import Page from "#lib/components/Page.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<Page title="Imprint" size="legal" class="space-y-7 text-sm leading-7 text-surface-300">
  <header class="space-y-3">
    <h1 class="text-2xl font-bold text-surface-50">Imprint</h1>
    <p>Impressum: who runs PIDRA and how to reach them.</p>
  </header>

  {#if data.name && data.email}
    <LegalSection title="Operator">
      <address class="not-italic text-surface-100">
        {data.name}
        {#each data.address as line (line)}<br />{line}{/each}
      </address>
      {#each data.details as line (line)}<p>{line}</p>{/each}
    </LegalSection>

    <LegalSection title="Contact">
      <p>
        Email: <a class="text-primary-300 underline break-all" href="mailto:{data.email}">{data.email}</a>
      </p>
      <p>
        This is also the contact for questions about your data, for access and deletion requests, and for the
        <a class="text-primary-300 underline" href="/privacy">Privacy Policy</a>.
      </p>
    </LegalSection>
  {:else}
    <p>The operator of this installation has not entered their details yet.</p>
  {/if}
</Page>
