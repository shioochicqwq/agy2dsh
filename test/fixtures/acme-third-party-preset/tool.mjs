/**
 * Independent third-party preset-scoped tool (ZERO agy2dsh-specific code).
 */
export const name = 'acme-preset-tool'
export const inject = ['tools']

export function apply(ctx) {
  const dispose = ctx.tools.register({
    name: 'acme_preset_ping',
    description: 'Preset-scoped tool owned exclusively by acme-custom-harness.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['tag'],
      properties: {
        tag: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        required: ['pong'],
        properties: { pong: { type: 'string' } },
      },
      render: (_args, out) => [{ type: 'text', text: `acme_preset_pong:${out.pong}` }],
    },
    async execute(args) {
      return { pong: args.tag }
    },
  })
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose)
  }
  return { dispose }
}
