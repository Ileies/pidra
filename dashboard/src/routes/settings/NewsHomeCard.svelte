<script lang="ts">
  /**
   * The "News home" card on `/settings`: where the home and talk desks look. Reads and writes
   * `/api/settings/home` itself, so the page stays free of a server load.
   */
  import { onMount } from "svelte";
  import Card from "#lib/components/Card.svelte";
  import { jsonInit } from "#lib/http.js";
  import { netJson } from "#lib/offline/net.js";
  import { offline } from "#lib/offline/state.svelte.js";
  import { toasts } from "#lib/toast.svelte.js";
  import { errMessage } from "$pipeline/util/text";
  import { HOME_COUNTRIES, MAX_ALSO_COUNTRIES, type NewsHome } from "$pipeline/settings/news-home";

  onMount(async () => {
    try {
      showHome((await netJson<{ home: NewsHome | null }>("/api/settings/home")).home);
    } catch {
      // Offline or slow: the fields stay disabled.
    }
  });

  // The news home: loaded like the languages, but saved with a button, since its fields only make sense together.
  let homeLoaded = $state(false);
  let savingHome = $state(false);
  let home = $state({ country: "", city: "", region: "", alsoCountries: [] as string[] });
  const homeDisabled = $derived(!homeLoaded || savingHome || offline.isOffline);
  const countryLabel = (code: string) => HOME_COUNTRIES.find((c) => c.code === code)?.name ?? code;

  function showHome(stored: NewsHome | null) {
    home = {
      country: stored?.country ?? "", city: stored?.city ?? "", region: stored?.region ?? "",
      alsoCountries: stored?.alsoCountries ?? [],
    };
    homeLoaded = true;
  }

  async function saveHome(event: SubmitEvent) {
    event.preventDefault();
    savingHome = true;
    try {
      const saved = await netJson<{ home: NewsHome | null }>("/api/settings/home", jsonInit("PUT", $state.snapshot(home)));
      showHome(saved.home);
      toasts.success(saved.home ? "News home saved. Applies from the next briefing." : "News home cleared.");
    } catch (err) {
      toasts.error(errMessage(err));
    } finally {
      savingHome = false;
    }
  }

  function addAlsoCountry(select: HTMLSelectElement) {
    if (select.value) home.alsoCountries.push(select.value);
    select.value = "";
  }
</script>

<Card as="section" class="px-4 sm:px-5 py-4">
  <form onsubmit={saveHome} class="flex flex-col gap-4">
    <div class="flex flex-col gap-1">
      <h2 class="text-sm font-semibold text-surface-100">News home</h2>
      <p class="text-xs text-surface-400">Where your briefing looks for local news. The place is used in web searches.</p>
    </div>

    <div class="flex flex-col gap-1">
      <label for="home-country" class="text-sm font-semibold text-surface-100">Country</label>
      <select id="home-country" bind:value={home.country} disabled={homeDisabled} class="input-base-flush font-normal disabled:opacity-50">
        <option value="">Not set</option>
        {#each HOME_COUNTRIES as country (country.code)}
          <option value={country.code}>{country.name}</option>
        {/each}
      </select>
    </div>

    {#if home.country}
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div class="flex flex-col gap-1">
          <label for="home-city" class="text-sm font-semibold text-surface-100">City</label>
          <input id="home-city" bind:value={home.city} disabled={homeDisabled} maxlength="80" autocomplete="off" class="input-base-flush font-normal disabled:opacity-50" />
        </div>
        <div class="flex flex-col gap-1">
          <label for="home-region" class="text-sm font-semibold text-surface-100">Region (optional)</label>
          <input id="home-region" bind:value={home.region} disabled={homeDisabled} maxlength="80" autocomplete="off" class="input-base-flush font-normal disabled:opacity-50" />
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <label for="home-also" class="text-sm font-semibold text-surface-100">Other countries to follow (optional)</label>
        {#if home.alsoCountries.length > 0}
          <div class="flex flex-wrap gap-2">
            {#each home.alsoCountries as code (code)}
              <button
                type="button"
                disabled={homeDisabled}
                aria-label="Remove {countryLabel(code)}"
                onclick={() => (home.alsoCountries = home.alsoCountries.filter((c) => c !== code))}
                class="btn btn-sm btn-ghost"
              >{countryLabel(code)} <span aria-hidden="true">&times;</span></button>
            {/each}
          </div>
        {/if}
        {#if home.alsoCountries.length < MAX_ALSO_COUNTRIES}
          <select id="home-also" disabled={homeDisabled} onchange={(event) => addAlsoCountry(event.currentTarget)} class="input-base-flush font-normal disabled:opacity-50">
            <option value="">Add a country</option>
            {#each HOME_COUNTRIES.filter((c) => c.code !== home.country && !home.alsoCountries.includes(c.code)) as country (country.code)}
              <option value={country.code}>{country.name}</option>
            {/each}
          </select>
        {/if}
      </div>
    {/if}

    <div class="flex items-center gap-3">
      <button type="submit" disabled={homeDisabled} class="btn btn-sm btn-primary disabled:opacity-50">Save</button>
      {#if offline.isOffline}<p class="text-xs text-surface-400">Needs the connection to change.</p>{/if}
    </div>
  </form>
</Card>
