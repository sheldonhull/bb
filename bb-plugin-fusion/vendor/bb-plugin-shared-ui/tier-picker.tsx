import { ChoiceCards } from "./choice-cards.js";

export type TierInfo = { id: string; provider: string; model: string; effort: string };
export type TierProviderStatus = { installed: boolean; tiers: TierInfo[] };

/**
 * Picks one of Provider Hub's configured inference tiers. Pure presentational: pass in the
 * `{installed, tiers}` status from your own plugin's cross-plugin forward to Provider Hub's
 * `tier_list` RPC (see this package's README for the ~10-line server-side snippet), and this
 * renders the loading/not-installed/no-tiers/choice-cards states for you.
 */
export function TierPicker({
  id,
  label = "Tier",
  status,
  value,
  onChange,
  disabled = false,
  loadingMessage = "Loading…",
  notInstalledMessage = "Provider Hub isn't installed. Install it to enable this feature.",
  noTiersMessage = "No tiers configured yet. Add one in Provider Hub's Inference tiers settings.",
}: {
  id: string;
  label?: string;
  status: TierProviderStatus | null;
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  loadingMessage?: string;
  notInstalledMessage?: string;
  noTiersMessage?: string;
}) {
  if (status === null) return <p className="text-2xs text-muted-foreground">{loadingMessage}</p>;
  if (!status.installed) {
    return (
      <p className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive">
        {notInstalledMessage}
      </p>
    );
  }
  if (status.tiers.length === 0) {
    return (
      <p className="rounded-md border border-dashed border-border p-2 text-2xs text-muted-foreground">
        {noTiersMessage}
      </p>
    );
  }
  return (
    <ChoiceCards
      id={id}
      label={label}
      value={value}
      options={status.tiers.map((entry) => ({
        value: entry.id,
        label: entry.id,
        description: `${entry.provider} · ${entry.model} · ${entry.effort}`,
      }))}
      disabled={disabled}
      onChange={onChange}
    />
  );
}
