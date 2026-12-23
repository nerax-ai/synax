export function setup(ctx) {
  ctx.bind({
    type: 'provider',
    id: 'test-provider',
    factory: async (_options, host) => ({
      id: host.instanceId,
      name: 'Test Provider',
      models: [],
      async chat() {
        throw new Error('Not implemented');
      },
    }),
  });
}
