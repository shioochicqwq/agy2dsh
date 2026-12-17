/** Keep DSH's native structured failure facts, including nested provider errors. */
export function nativeFailure(error) {
  const chain = [];
  const seen = new Set();
  for (let item = error; item && !seen.has(item); item = item.cause) {
    seen.add(item);
    chain.push(item);
  }
  const facts = chain.find(item => item.failure?.code && item.failure?.message)?.failure;
  const status = [facts?.status, ...chain.map(item => item.status)].find(n => Number.isInteger(n) && n >= 400 && n <= 599);
  const code = facts?.code ?? chain.find(item => typeof item.code === 'string')?.code
    ?? (status === 402 ? 'QUOTA' : status === 429 ? 'RATE_LIMIT' : 'UNKNOWN');
  const message = facts?.message ?? chain.find(item => item.status === status && status)?.message ?? (typeof error?.message === 'string' ? error.message : String(error ?? 'Unknown error'));
  if (message === code && ['AGY_PREFIX_TRIM', 'AGY_UNVERIFIED_SERIALIZATION'].includes(code)) {
    return { code, message: 'AGY stopped before it could verify the complete input. History was retained. Compact the session or reduce the input before retrying.' };
  }
  const details = code === 'AGY_STEP_TOO_LARGE' && chain.find(item => item.details)?.details;
  return { ...facts, code, message, ...(status ? { status } : {}), ...(details ? { details } : {}) };
}

/** The pinned upstream BasicCompactionEngine chooses the last answered route,
 * then the request header, then agent options; apply its exact-model override. */
export async function compactorRoute(engine, agent) {
  let answered;
  try { answered = (await engine?.answeredRoute)?.stateOf(agent.session); } catch { /* uninitialized projection */ }
  const target = [answered, agent.session.requestHeader?.()?.config, agent.options, agent.model?.current?.()]
    .find(route => route?.provider && route?.model);
  const config = engine?.config ?? {};
  const policy = config.modelPolicies?.find(row => row.provider === target?.provider && row.model === target?.model);
  const provider = policy?.summarizationProvider ?? config.summarizationProvider;
  const model = policy?.summarizationModel ?? config.summarizationModel;
  return provider && model ? { provider, model } : target;
}

export class CompactionFailure extends Error {}

export async function compactionFailure(error, engine, agent, detail = 'Compaction failed') {
  if (error instanceof CompactionFailure) return error;
  const facts = nativeFailure(error);
  const route = await compactorRoute(engine, agent);
  const suffix = route?.provider && route?.model ? route.provider + '/' + route.model : 'unknown compactor model';
  const status = facts.status ? ' (HTTP ' + facts.status + ')' : '';
  const message = detail + ' [' + facts.code + status + ']: ' + facts.message + '. Please retry. — ' + suffix;
  const result = new CompactionFailure(message, { cause: error });
  result.failure = { ...facts, message };
  return result;
}
