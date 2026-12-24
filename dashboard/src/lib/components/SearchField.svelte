<script lang="ts">
  /** A live search box: magnifier, clear button, no submit. `oninput` gets every new value, "" on clear. */
  import Search from "@lucide/svelte/icons/search";
  import X from "@lucide/svelte/icons/x";

  interface Props {
    value: string;
    oninput: (value: string) => void;
    placeholder: string;
    /** The accessible name; the box has no visible label. */
    label: string;
    class?: string;
  }

  let { value, oninput, placeholder, label, class: extra = "" }: Props = $props();
</script>

<div class="relative min-w-0 {extra}">
  <Search class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-surface-400" aria-hidden="true" />
  <input
    type="search"
    {value}
    oninput={(event) => oninput(event.currentTarget.value)}
    {placeholder}
    aria-label={label}
    class="input-base w-full pl-9 pr-9 [&::-webkit-search-cancel-button]:appearance-none"
  />
  {#if value}
    <button
      type="button"
      onclick={() => oninput("")}
      aria-label="Clear search"
      class="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded border-none bg-transparent text-surface-400 hover:text-surface-100"
    ><X class="h-4 w-4" aria-hidden="true" /></button>
  {/if}
</div>
