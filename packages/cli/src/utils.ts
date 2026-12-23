import { FileConfigStore } from '@synax-ai/server';

export function getConfigStore() {
  return FileConfigStore.forApp('synax');
}
