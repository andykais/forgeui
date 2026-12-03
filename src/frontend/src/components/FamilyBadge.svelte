<script lang="ts">
  /**
   * A model family, the one way it is shown (§8.1): its name in the badge's
   * uppercase mono, tinted for a family and grey for `unset`. Every place
   * that names a family as a label uses this; a control that names one (a
   * filter chip, the family picker) uses the same lettering through the
   * `family-name` class, so the two read as one thing.
   */
  interface Props {
    family: string | null | undefined;
  }

  let { family }: Props = $props();
</script>

{#if family}
  <span class="badge family-badge" class:accent={family !== "unset"} data-family={family}
    >{family}</span
  >
{/if}

<style>
  .family-badge {
    white-space: nowrap;
  }
</style>
