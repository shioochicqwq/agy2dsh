import assert from 'node:assert/strict'
// Only against the suite's throwaway DSH_HOME, after real install and authentication.
export async function verifyWebSettings({rpc,httpRequest,base,authCookie}) {
  const index=await httpRequest(base+'/',{headers:{cookie:authCookie}})
  const rev=index.body.match(/agy2dsh\/client\.js(?:&(?:amp;)?|\\u0026)rev=([a-zA-Z0-9_-]+)/)?.[1]
  assert.ok(rev,'official __DSH_BOOT__ advertises the revisioned package module')
  const source=await httpRequest(base+'/plugins/??agy2dsh/client.js&rev='+rev,{headers:{cookie:authCookie}})
  assert.equal(source.status,200,'private package browser module is served by official web plugin roster')
  assert.match(source.body,/__ModuleLoader__\.load/)
  assert.match(source.body,/plugins\.bundle\.config/)
  const read=async()=>{const r=await rpc('settings/describe');assert.equal(r.result?.ok,true);return r.result.value.namespaces.find(n=>n.ns==='agy2dsh')}
  const ns=await read();assert.ok(ns,'active canonical settings descriptor')
  const path=['prompt','identity','enabled'],before=ns.value.prompt.identity.enabled
  const write=(ops,expectedRevision)=>rpc('settings/mutate',{ns:'agy2dsh',ops,expectedRevision})
  const updated=await write([{op:'set',path,value:!before}],ns.revision);assert.equal(updated.result?.ok,true,JSON.stringify(updated.result))
  const after=await read();assert.equal(after.value.prompt.identity.enabled,!before)
  const stale=await write([{op:'set',path,value:before}],ns.revision);assert.equal(stale.result?.ok,false)
  const restore=Object.hasOwn(ns.user?.prompt?.identity??{},'enabled')?{op:'set',path,value:before}:{op:'unset',path}
  assert.equal((await write([restore],after.revision)).result?.ok,true)
  const clean=await read();assert.equal(clean.value.prompt.identity.enabled,before)
  // The executable path is a bootstrap administrator setting, not a browser RPC.
  assert.equal((await write([{op:'set',path:['acp','executable'],value:'/not-a-command'}],clean.revision)).result?.ok,false)
  const checkpoint=['compactor','interceptNativeAutoCheckpoint']
  assert.equal(clean.value.compactor.interceptNativeAutoCheckpoint,false)
  for(const key of ['nativeCheckpointExecutable','nativeCheckpointSha256']) {
    assert.equal((await write([{op:'set',path:['compactor',key],value:'not-writable'}],clean.revision)).result?.ok,false)
  }
  assert.equal((await write([{op:'set',path:checkpoint,value:true}],clean.revision)).result?.ok,true)
  const enabled=await read()
  assert.equal(enabled.value.compactor.interceptNativeAutoCheckpoint,true)
  assert.equal((await write([{op:'unset',path:checkpoint}],enabled.revision)).result?.ok,true)
  assert.equal((await read()).value.compactor.interceptNativeAutoCheckpoint,false)
}
