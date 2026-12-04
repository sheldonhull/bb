# Bb-plugin-shared-ui

Shared, presentational React components for this monorepo's BB plugin frontends. The package
provides raw `.tsx` source with no build step. `bb plugin build`'s esbuild bundler compiles and
inlines it straight into each consuming plugin's `dist/app.js`, the same way it inlines any other
npm dependency. Nothing here calls an RPC or knows about a specific plugin's contract. It only
takes plain props.

## Using it in a plugin

1. Add a `file:` dependency pointing at this package from the plugin's own directory, e.g. from
   `bb-plugin-<name>/package.json`:

   ```json
   "dependencies": {
     "bb-plugin-shared-ui": "file:../packages/bb-plugin-shared-ui"
   }
   ```

2. Run that plugin's own `deps` task (or `aube install`) so the dependency resolves.
3. Import from it like any other package: `import { TierPicker } from "bb-plugin-shared-ui";`

## `TierPicker`

Renders the loading / "Provider Hub isn't installed" / "no tiers configured" / choice-cards
states for picking one of Provider Hub's configured inference tiers. It never calls
`bb.sdk.plugins.callRpc` itself. That has to happen in your own plugin's **server**, since only a
plugin's server context can reach another plugin's RPC. Forward it with a small RPC method of
your own. See `bb-plugin-provider-hub`'s `foundry_connection_status` or
`bb-plugin-azure-devops-board`'s `classifierProviderStatus` for the pattern. Then feed the result
straight into `<TierPicker status={...} value={...} onChange={...} />` from your frontend.

## `ChoiceCards`

The lower-level radiogroup-of-cards primitive `TierPicker` is built on. Use it directly for any
other "pick one of several labelled options" UI that wants the same look.
