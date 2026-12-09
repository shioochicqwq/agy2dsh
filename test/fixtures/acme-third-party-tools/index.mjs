/**
 * Independent third-party DSH tool plugin (ZERO agy2dsh-specific code).
 * Uses only standard DSH 0.2.3-alpha.3 `ctx.tools.register(...)` contracts.
 */
export const name = 'acme-third-party-tools'
export const inject = ['tools']

// 1x1 valid PNG pixel (base64) for multimodal tool output verification.
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export function apply(ctx) {
  let dynamicDisposer = null

  const disposers = []

  disposers.push(
    ctx.tools.register({
      name: 'acme_calc',
      description: 'Third-party arithmetic calculator provided by acme-third-party-tools.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['op', 'a', 'b'],
        properties: {
          op: { type: 'string', enum: ['add', 'mul', 'div'] },
          a: { type: 'number' },
          b: { type: 'number' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['value'],
          properties: { value: { type: 'number' } },
        },
        render: (_args, out) => [{ type: 'text', text: `acme_calc=${out.value}` }],
      },
      async execute(args) {
        if (args.op === 'add') return { value: args.a + args.b }
        if (args.op === 'mul') return { value: args.a * args.b }
        if (args.op === 'div') {
          if (args.b === 0) throw new Error('division by zero in acme_calc')
          return { value: args.a / args.b }
        }
        throw new Error(`unsupported op: ${args.op}`)
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'acme_chart',
      description: 'Third-party tool returning text and a PNG image block.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['label'],
        properties: {
          label: { type: 'string' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['label', 'imageBase64'],
          properties: {
            label: { type: 'string' },
            imageBase64: { type: 'string' },
          },
        },
        render: (_args, out) => [
          { type: 'text', text: `Chart: ${out.label}` },
          { type: 'image', data: out.imageBase64, mimeType: 'image/png' },
        ],
      },
      async execute(args) {
        return { label: args.label, imageBase64: TINY_PNG_BASE64 }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'acme_toggle_tool',
      description: 'Dynamically registers or unregisters the acme_ephemeral_echo tool.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['enable'],
        properties: {
          enable: { type: 'boolean' },
        },
      },
      output: {
        schema: {
          type: 'object',
          required: ['enabled'],
          properties: { enabled: { type: 'boolean' } },
        },
        render: (_args, out) => [{ type: 'text', text: `acme_ephemeral_echo enabled=${out.enabled}` }],
      },
      async execute(args) {
        if (args.enable) {
          if (!dynamicDisposer) {
            dynamicDisposer = ctx.tools.register({
              name: 'acme_ephemeral_echo',
              description: 'Dynamically registered third-party echo tool.',
              parameters: {
                type: 'object',
                additionalProperties: false,
                required: ['message'],
                properties: { message: { type: 'string' } },
              },
              output: {
                schema: { type: 'object', required: ['echo'], properties: { echo: { type: 'string' } } },
                render: (_a, v) => [{ type: 'text', text: `ephemeral:${v.echo}` }],
              },
              async execute(innerArgs) {
                return { echo: innerArgs.message }
              },
            })
          }
          return { enabled: true }
        }
        if (dynamicDisposer) {
          dynamicDisposer()
          dynamicDisposer = null
        }
        return { enabled: false }
      },
    }),
  )

  const disposeAll = () => {
    if (dynamicDisposer) {
      try { dynamicDisposer() } catch { /* ignore */ }
      dynamicDisposer = null
    }
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* ignore */ }
    }
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => disposeAll)
  }
  return { dispose: disposeAll }
}
