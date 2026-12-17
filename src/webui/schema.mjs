// The root entry ID is the host configuration namespace. Only safe, live leaves
// are exposed; executable, shell arguments, token directories and sandbox paths
// remain host-admin bootstrap configuration, never editable from this form.
export function settingsSchema(z) {
  const vol = (x) => x.volatile()
  const str = () => vol(z.string())
  return z.object({
    enhancements: z.object({
      useStockDshMode: vol(z.boolean().default(true)),
      fileEditBackend: vol(z.union(['pi','stock','external'].map(x=>z.const(x))).default('pi')),
    }),
    defaultPreset: vol(z.string().default('agy-native')),
    acp: z.object({standardAutoDefer:vol(z.boolean().default(true)), mcpChannelMode:vol(z.union(['auto','unified','dual'].map(x=>z.const(x))).default('auto'))}),
    prompt:z.object({identity:z.object({enabled:vol(z.boolean().default(true))})}),
    compactor: z.object({
      summarizationProvider: str(),
      summarizationModel: str(),
      summarizationScope: vol(z.union(['agy-native', 'all'].map(x => z.const(x))).default('agy-native')),
      fallbackEnabled: vol(z.boolean().default(true)),
      fallbackProvider: str(),
      fallbackModel: str(),
      interceptNativeAutoCheckpoint: vol(z.boolean().default(false)),
      nativeCheckpointPolicy: vol(z.union(['ask', 'dsh-recompact', 'keep-agy'].map(x => z.const(x))).default('ask')),
    }),
  })
}
export function readSettings(raw) {
  if (raw == null || typeof raw !== 'object') return raw
  if (typeof raw.get === 'function') return readSettings(raw.get())
  if (Array.isArray(raw)) return raw.map(readSettings)
  return Object.fromEntries(Object.entries(raw).map(([key,v])=>[key,readSettings(v)]))
}
