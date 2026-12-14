import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {readSettings} from '../src/webui/schema.mjs'

test('native bundle page registers only while served; stages a version-fenced model pair, not a primary selection',async()=>{
  let manifest, page, props, state=[],index=0
  const disposers=[],ops=[],components=Object.fromEntries(['SettingsForm','Switch','Button','Menu'].map(x=>[x,x]))
  const react={createElement:(type,props,...children)=>({type,props,children}),useEffect(){},useSyncExternalStore:(_sub,get)=>get(),useState(init){const i=index++;return [i in state?state[i]:init,v=>{state[i]=typeof v==='function'?v(i in state?state[i]:init):v}]}}
  vm.runInNewContext(readFileSync(new URL('../src/webui/client.js',import.meta.url),'utf8'),{window:{__ModuleLoader__:{load:m=>{manifest=m}}}})
  assert.equal(manifest.id,'agy2dsh')
  const mod=manifest.factory(id=>id==='react'?react:id==='@deepseek-ai/dsh-client-ui-primitives/client'?components:assert.fail(id))
  const value={defaultPreset:'agy-optimized-e2'}
  const form={getSnapshot:()=>({status:'ready',value,writable:true,revision:11}),mutate:async(...args)=>{ops.push(args);return true}}
  const catalog={ok:true,value:{groups:[
    {id:'antigravity-acp',name:'Antigravity',models:[{id:'claude-opus-5-5',name:'Opus 5.5'}]},
    {id:'deepseek-official',name:'DeepSeek',models:[{id:'deepseek-flash',name:'Flash'}]},
  ]}}
  const ctx={locale:{register:()=>()=>{}},remote:{models:{catalog:async()=>catalog},settings:{}},configForms:{get:()=>form,whileServed:(ids,fn)=>{assert.equal(ids.join(), 'agy2dsh');return fn()}},slots:{inject:(_n,fn)=>fn(),register:(s,p)=>{assert.equal(s.key,'agy2dsh');assert.equal(s.name,'plugins.bundle.config');page=p;props=s.inject();return()=>{page=null}}},effect:fn=>disposers.push(fn())}
  mod.apply(ctx)
  assert.ok(mod.inject.includes('remote.models'))
  assert.equal(await props.query(),catalog)
  const render=()=>{index=0;return page({...props,t:key=>key})}
  const first=render()
  assert.equal(first.type,'SettingsForm')
  const fallback=view=>view.children.find(x=>x?.props?.label==='mode').props
  assert.equal(fallback(first).value,'agy-optimized-preview')
  assert.deepEqual(Array.from(fallback(first).options.slice(1),item=>item.label),
    ['DSH Standard','PTC','Minimal','Creator','AGY Native','AGY Optimized'])
  value.defaultPreset='agy-dsh-cordis'
  assert.equal(fallback(render()).value,'cordis')
  assert.equal(render().props.state.dirty,false)
  const checkpointSwitch=first.children.flatMap(x=>x?.children??[]).find(x=>x?.props?.label==='nativeCheckpoint')
  assert.equal(checkpointSwitch.props.checked,false)
  checkpointSwitch.props.onChange(true)
  first.children.find(x=>x?.props?.label==='provider').props.pick(JSON.stringify(['other','example']))
  assert.equal(ops.length,0)
  await render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(ops)),[[[{op:'set',path:['compactor','interceptNativeAutoCheckpoint'],value:true},{op:'set',path:['compactor','summarizationProvider'],value:'other'},{op:'set',path:['compactor','summarizationModel'],value:'example'}],11]])
  // The compaction fallback offers the host default plus non-AGY routes only:
  // falling back to AGY would hit the same replay budget again.
  state[3]=catalog.value.groups
  const fallbackPicker=render().children.find(x=>x?.props?.label==='fallback').props
  assert.equal(fallbackPicker.value,'')
  assert.deepEqual(JSON.parse(JSON.stringify(fallbackPicker.options)), [{id:'',label:'fallbackAuto'},{id:JSON.stringify(['deepseek-official','deepseek-flash']),label:'DeepSeek / Flash'}])
  fallbackPicker.pick(JSON.stringify(['deepseek-official','deepseek-flash']))
  await render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(ops.at(-1))),[[{op:'set',path:['compactor','fallbackProvider'],value:'deepseek-official'},{op:'set',path:['compactor','fallbackModel'],value:'deepseek-flash'}],11])
  // Choosing the host default again clears both halves of the pair.
  render().children.find(x=>x?.props?.label==='fallback').props.pick('')
  await render().props.onSave()
  assert.deepEqual(JSON.parse(JSON.stringify(ops.at(-1))),[[{op:'unset',path:['compactor','fallbackProvider']},{op:'unset',path:['compactor','fallbackModel']}],11])
  disposers.reverse().forEach(fn=>fn());assert.equal(page,null)
})
test('host read samples current volatile values without dropping unedited host-only config',()=>{
  let mode=true; const x={acp:{standardAutoDefer:{get:()=>mode},executable:'/host/agy'},extra:['x']}
  assert.equal(readSettings(x).acp.standardAutoDefer,true);mode=false;assert.deepEqual(readSettings(x),{acp:{standardAutoDefer:false,executable:'/host/agy'},extra:['x']})
})
