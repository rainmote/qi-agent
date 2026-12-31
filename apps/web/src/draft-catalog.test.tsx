import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderSettings } from "./types";
import { draftCatalog } from "./use-draft-models";

const baseProvider: ProviderSettings = {
  id: "openai",
  name: "OpenAI API",
  protocol: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  apiKeyConfigured: false,
  authType: "api-key",
  authStatus: "missing",
  models: [{ id: "gpt-5.6-sol", name: "gpt-5.6-sol" }],
};

test("draft choices preserve configured defaults and distinguish identical model names", () => {
  const api: ProviderSettings = { ...baseProvider, apiKeyConfigured: true, authStatus: "configured" };
  const subscription: ProviderSettings = { ...api, id: "chatgpt", authType: "chatgpt-subscription", apiKeyConfigured: false };
  const other = { ...api, id: "other", name: "Another provider" };
  const providers = [other, api, subscription];
  const catalog = draftCatalog(providers, null, null)!;
  assert.equal(catalog.current?.["settings-provider-id"], "chatgpt");
  assert.equal(draftCatalog([other, api, { ...subscription, models: [] }], null, null)?.current?.["settings-provider-id"], "openai");
  assert.equal(draftCatalog([baseProvider, { ...subscription, authStatus: "expired" }], null, null)?.providers.length, 0);
  const removed = catalog.providers[0];
  assert.equal(draftCatalog([api], { current: removed, providers: [removed] }, removed.id)?.current?.["settings-provider-id"], "openai");
  const remembered = { ...catalog.providers[0], id: "runtime-id" };
  const worker = { current: remembered, providers: [remembered] };
  assert.equal(draftCatalog(providers, worker, remembered.id)?.current?.["settings-provider-id"], "other");
  assert.equal(draftCatalog(providers, worker, catalog.providers[1].id)?.current?.["settings-provider-id"], "openai");
  assert.equal(draftCatalog(providers, { current: { id: "offline" }, providers: [{ id: "offline" }] }, null), null);
});
