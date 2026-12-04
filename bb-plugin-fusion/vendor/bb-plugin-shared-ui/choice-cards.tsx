import { cn } from "./lib/cn.js";

export type ChoiceOption<T extends string> = { value: T; label: string; description: string };

// Mirrors the Security plugin's ChoiceCards pattern: a radiogroup of cards instead of a bare
// <select>, so each option's detail line is readable at a glance while picking.
export function ChoiceCards<T extends string>({
  id,
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  value: T;
  options: readonly ChoiceOption<T>[];
  disabled: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <fieldset className="min-w-0" disabled={disabled}>
      <legend className="text-2xs font-medium text-muted-foreground">{label}</legend>
      <div
        className="mt-1.5 grid min-w-0 gap-2 sm:grid-cols-2"
        role="radiogroup"
        aria-label={label}
      >
        {options.map((option) => {
          const selected = option.value === value;
          return (
            <label
              className={cn(
                "relative min-w-0 rounded-md border px-3 py-2 transition-colors",
                selected
                  ? "border-primary/70 bg-primary/10 text-foreground shadow-sm"
                  : "border-border bg-background text-foreground hover:border-primary/40 hover:bg-muted/40",
                disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer"
              )}
              key={option.value}
            >
              <input
                aria-label={option.label}
                checked={selected}
                className="peer sr-only"
                disabled={disabled}
                name={id}
                onChange={() => onChange(option.value)}
                type="radio"
                value={option.value}
              />
              <span className="flex min-w-0 items-start gap-2 peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-primary">
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 grid size-3 shrink-0 place-items-center rounded-full border",
                    selected ? "border-primary" : "border-muted-foreground/60"
                  )}
                >
                  {selected ? <span className="size-1.5 rounded-full bg-primary" /> : null}
                </span>
                <span className="min-w-0">
                  <span className="block truncate font-mono text-2xs font-medium">
                    {option.label}
                  </span>
                  <span className="mt-0.5 block truncate text-[10px] leading-4 text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
