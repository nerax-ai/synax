import type { Provider, LanguageModel } from '@synax-ai/sdk';

// Forward accessors on their original receiver (plugins may have private fields).
// Replacing the local catalogue never recreates clients or touches credentials.
export class CatalogProvider implements Provider {
  readonly #source: Provider;
  constructor(
    source: Provider,
    private local?: LanguageModel[],
  ) {
    this.#source = source;
  }
  get id() {
    return this.#source.id;
  }
  get name() {
    return this.#source.name;
  }
  get language() {
    return this.#source.language;
  }
  get protocols() {
    return this.#source.protocols;
  }
  get passthrough() {
    return this.#source.passthrough;
  }
  get decision() {
    return this.#source.decision;
  }
  get models() {
    return this.local ?? this.#source.models;
  }
  setModels(models: LanguageModel[]) {
    this.local = models;
  }
}
