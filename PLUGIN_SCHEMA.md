# Plugin Schema and Contribution Contract

Synax plugins declare contribution metadata and serializable option schemas in `manifest.json`. Runtime `setup()` only binds executable implementations; it does not redeclare descriptors.

## Manifest

```json
{
  "manifestVersion": 1,
  "id": "@example/provider-demo",
  "name": "Demo Provider",
  "version": "1.0.0",
  "runtime": { "main": "index.js" },
  "contributes": {
    "provider": {
      "id": "demo",
      "displayName": "Demo Provider",
      "executable": true,
      "schema": {
        "fields": [
          { "name": "apiKey", "type": "string", "description": "API key", "required": true, "secret": true },
          { "name": "baseURL", "type": "string", "default": "https://api.example.com" },
          { "name": "timeout", "type": "number", "default": 30000 },
          { "name": "debug", "type": "boolean", "default": false }
        ]
      }
    }
  }
}
```

Only JSON-serializable fields are allowed. Secret fields are persisted as Host-owned `SecretRef` metadata, never as raw values in plugin desired state, snapshots, events, or locks.

## Runtime binding

```ts
import type { SynaxPluginContext } from '@synax-ai/sdk';

export function setup(ctx: SynaxPluginContext) {
  ctx.bind({
    type: 'provider',
    id: 'demo',
    factory: async (options, host) => ({
      id: host.instanceId,
      name: 'Demo Provider',
      language: {
        async generate() {
          throw new Error(`Not implemented for ${String(options.baseURL)}`);
        },
        async *stream() {},
        async models() {
          return [];
        }
      }
    })
  });
}
```

The binding ID is local to the plugin. Host configuration always uses the canonical reference:

```json
{ "id": "demo-1", "use": "@example/provider-demo/demo", "options": {} }
```

Legacy short references and imperative runtime metadata registration are not supported.

## CLI discovery

Online CLI commands obtain descriptors from the Server-owned `PluginAdminService`. Explicit offline inspection reads only the source Manifest and does not start a Registry, take a writer lease, mutate desired state, install dependencies, import runtime code, or call `setup()`.

The CLI combines descriptor defaults with field defaults before prompting, matching runtime option validation.
