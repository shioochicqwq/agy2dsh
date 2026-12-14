// Official DSH browser module ABI (0.3.0-rc.1). No bundled React, CSS or renderer.
window.__ModuleLoader__.load({id:'agy2dsh',factory(require) {
  const R=require('react'), h=R.createElement
  const {SettingsForm,Switch,Button,Menu}=require('@deepseek-ai/dsh-client-ui-primitives/client')
  const ns='settings.agy2dsh', slot='plugins.bundle.config'
  const en={overlays:'File edit backend changes take effect on profile reload. External leaves edit to another plugin. Stock apply_patch stays available. Minimal and independently composed presets are unaffected.',noEffort:'DSH 0.3.0-rc.1’s summary engine does not accept a separate reasoning level.',document:'Open host DSH configuration',title:'Antigravity adapter',mode:'Adapter fallback preset',provider:'Summary model (Native / Optimized)',fallback:'Compaction fallback model',fallbackAuto:'Host default model',fallbackHelp:'Used only when the AGY replay budget rejects the history; the summary then comes from this model so compaction can finish.',effort:'Summary reasoning effort',channel:'MCP channel',identity:'Antigravity default identity',disclosure:'Standard progressive disclosure',pi:'Pi batch edit',inherit:'Inherit',save:'Save',saving:'Saving…',readOnly:'Read-only deployment',unavailable:'Plugin unavailable',saveFailed:'Settings changed or could not be saved. Reopen before retrying.',lifecycle:'Identity and Standard disclosure: next invocation. Transport: new ACP host. Summary model (Native and Optimized) and preset composition: reload the profile. DSH Native uses its scoped engine. Explicit DSH session choices take priority.',diagnostics:'For the installed CLI path, version, authentication and MCP diagnostics, run agy2dsh check on the host. To sign in explicitly, run agy acp --login in the host terminal. No credentials are shared here.',permissions:'Use the session’s standard DSH permissions control. /compact uses the session compactor.',catalogError:'Model directory unavailable; no fabricated model choices are shown.'}
  const zh={overlays:'编辑工具设置需重载配置。选择第三方时，本插件不注册 edit；原生 apply_patch 保留。Minimal 和独立第三方预设不受影响。',noEffort:'DSH 0.3.0-rc.1 的压缩器不接受独立推理强度。',document:'打开宿主 DSH 配置文件',title:'Antigravity 适配器',mode:'适配器回退模式',provider:'压缩模型（Native / Optimized）',fallback:'压缩回退模型',fallbackAuto:'宿主默认模型',fallbackHelp:'仅当 AGY 重放预算拒收历史时使用；摘要改由该模型生成，让压缩仍能完成。',effort:'压缩推理强度',channel:'MCP 通道',identity:'Antigravity 默认身份',disclosure:'Standard 渐进披露',pi:'Pi 批量编辑',inherit:'继承',save:'保存',saving:'保存中…',readOnly:'部署为只读',unavailable:'插件不可用',saveFailed:'设置已变更或保存失败，请重新打开。',lifecycle:'身份和 Standard 披露下次调用生效；通道在新 ACP 宿主生效。Native 与 Optimized 压缩模型、Preset 组件调整需重载配置。DSH Native 使用自身作用域压缩器，DSH 显式会话选择优先。',diagnostics:'在宿主终端运行 agy2dsh check 查看 CLI 路径、版本、认证及 MCP 诊断。需登录时主动运行 agy acp --login。本页不接触凭证。',permissions:'使用会话内的 DSH 原生权限控件；/compact 调用当前会话压缩器。',catalogError:'无法读取模型目录，不显示猜测的模型选项。'}
  Object.assign(en,{hostTitle:'Antigravity CLI on this host',versionUnknown:'Version not probed',missing:'Not installed',authLabel:'Cached Google login',mcpLabel:'Expected MCP channel',refresh:'Refresh status',hostUnavailable:'Host diagnostics unavailable',hostDisabled:'Actions not enabled by this host (or not applicable). Use the host terminal for login on headless deployments.',install:'Install managed CLI',update:'Update managed CLI',login:'Start Google login in host terminal',confirm:'Confirm the host action',cancel:'Cancel',running:'Host action running…',hostError:'Host action failed',piEdit:'File edit backend',stock:'Stock DSH edit',external:'Third-party edit'})
  Object.assign(zh,{hostTitle:'宿主 Antigravity CLI',versionUnknown:'尚未探测版本',missing:'未安装',authLabel:'本机 Google 登录状态',mcpLabel:'预计使用的 MCP 通道',refresh:'刷新状态',hostUnavailable:'无法读取宿主诊断信息',hostDisabled:'宿主未启用操作，或该操作不适用。无交互终端的部署需在宿主终端登录。',install:'安装托管 CLI',update:'更新托管 CLI',login:'在宿主终端启动 Google 登录',confirm:'确认宿主操作',cancel:'取消',running:'宿主正在执行…',hostError:'宿主操作失败',piEdit:'文件编辑工具',stock:'DSH 原生 edit',external:'第三方 edit'})
  const authLabels={en:{authenticated:'Signed in (cached)',unauthenticated:'Not signed in',expired:'Expired',invalid:'Unavailable',unknown:'Unknown'},zh:{authenticated:'已登录（本机缓存）',unauthenticated:'未登录',expired:'已过期',invalid:'不可用',unknown:'未知'}}
  Object.assign(en,{nativeCheckpoint:'Use patched copy to disable AGY auto-checkpoints',nativeCheckpointHelp:'Off uses the original CLI. On requires a host-configured, verified executable copy and SHA-256 pin; an invalid copy prevents launch. Applies to new sessions/hosts; reload the profile for existing ones. Frozen E2 and auxiliary requests are unchanged. This does not enable mid-turn request compaction.'})
  Object.assign(zh,{nativeCheckpoint:'使用补丁副本关闭 AGY 自动 checkpoint',nativeCheckpointHelp:'关闭时使用原版 CLI。开启需要宿主预先配置已验证的可执行副本和 SHA-256；校验失败将拒绝启动。新会话／宿主生效，现有会话需重载配置。冻结 E2 和辅助请求不变，也不会启用轮内请求压缩。'})
  for(const [k,v] of Object.entries(authLabels.en)) en['auth.'+k]=v
  for(const [k,v] of Object.entries(authLabels.zh)) zh['auth.'+k]=v
  const path=(obj,key)=>key.split('.').reduce((a,k)=>a?.[k],obj)
  function Picker({label,value,options,pick,disabled}) {
    const [open,setOpen]=R.useState(false)
    return h(Menu,{portal:true,align:'start',open,onClose:()=>setOpen(false),items:options,selectedId:value,onSelect:id=>{setOpen(false);pick(id)},anchor:h(Button,{type:'button',variant:'outline',disabled,'aria-haspopup':'menu','aria-expanded':open,onClick:()=>setOpen(!open)},label+': '+(options.find(o=>o.id===value)?.label??value))})
  }
  function HostActions({call,t}) {
    const [data,D]=R.useState(null),[query,Q]=R.useState(false),[confirm,C]=R.useState(null),[running,S]=R.useState(false),[error,E]=R.useState(null)
    const refresh=async()=>{
      Q(true)
      try{const status=await call('status');D(status.ok?status:null)}catch{D(null)}finally{Q(false)}
    }
    R.useEffect(()=>{void refresh()},[call])
    const run=async()=>{
      if(!confirm||running||!data?.actions?.[confirm])return
      S(true);E(null)
      try{const result=await call(confirm);if(!result.ok)E(result.code)}catch{E('unavailable')}
      finally{S(false);C(null);void refresh()}
    }
    const actions=['install','update','login'].filter(k=>data?.actions?.[k])
    return h('section',null,
      h('h3',null,t('hostTitle')),
      h(Button,{type:'button',variant:'outline',disabled:query||running,onClick:refresh},t('refresh')),
      data?h('div',null,
        h('p',null,data.binary.found?(data.binary.version??t('versionUnknown'))+(data.binary.source?' ('+data.binary.source+')':''):t('missing')),
        h('p',null,t('authLabel')+': '+t('auth.'+data.auth)),
        h('p',null,t('mcpLabel')+': '+data.mcp.detected)):h('p',null,t('hostUnavailable')),
      data&&actions.length===0?h('p',null,t('hostDisabled')):null,
      ...actions.map(k=>h(Button,{type:'button',variant:'outline',key:k,disabled:running,onClick:()=>{C(k);E(null)}},t(k))),
      confirm?h('div',{role:'status'},h('p',null,t(confirm)),
        h(Button,{type:'button',disabled:running,onClick:run},t('confirm')),
        h(Button,{type:'button',variant:'outline',disabled:running,onClick:()=>C(null)},t('cancel'))):null,
      running?h('p',{role:'status'},t('running')):null,
      error?h('p',{role:'alert'},t('hostError')+': '+error):null)
  }
  function Page({form,query,watch,openDocument,hostAction,t}) {
    const snap=R.useSyncExternalStore(fn=>form.subscribe(fn),()=>form.getSnapshot())
    const [draft,D]=R.useState(null),[saving,S]=R.useState(false),[failed,F]=R.useState(false),[groups,G]=R.useState([]),[bad,B]=R.useState(false)
    R.useEffect(()=>{let generation=0
      const refresh=async()=>{const id=++generation;try{const r=await query();if(id===generation){G(r.ok?r.value.groups:[]);B(!r.ok)}}catch{if(id===generation){G([]);B(true)}}}
      void refresh();const off=watch(refresh);return()=>{++generation;off.forEach(fn=>fn())}
    },[query,watch])
    const effective=k=>draft&&Object.hasOwn(draft.ops,k)?draft.ops[k]??path(snap.base,k):path(snap.value,k)
    const change=ops=>{F(false);D(d=>({revision:d?.revision??snap.revision,ops:{...d?.ops,...ops}}))}
    const save=async()=>{if(!draft||saving||!snap.writable)return;S(true);try{const ok=await form.mutate(Object.entries(draft.ops).map(([k,value])=>value==null?{op:'unset',path:k.split('.')}:{op:'set',path:k.split('.'),value}),draft.revision);if(ok)D(null);F(!ok)}catch{F(true)}finally{S(false)}}
    const disabled=saving||!snap.writable, option=x=>({id:x,label:x}), inherit={id:'',label:t('inherit')}
    const route=(p,m)=>p&&m?JSON.stringify([p,m]):''
    const pk='compactor.summarizationProvider',mk='compactor.summarizationModel'
    const p=effective(pk),m=effective(mk)
    const picker=(key,label,values)=>h(Picker,{key,label:t(label),value:effective(key)??'',options:[inherit,...values.map(option)],disabled,pick:id=>change({[key]:id||null})})
    const modes={standard:'DSH Standard',ptc:'PTC',minimal:'Minimal',cordis:'Creator','agy-native':'AGY Native','agy-optimized-preview':'AGY Optimized'}
    const fallback=effective('defaultPreset')??''
    const mode=fallback==='agy-optimized-e2'?'agy-optimized-preview':fallback.replace(/^agy-dsh-(standard|ptc|minimal|cordis)$/,'$1')
    return h(SettingsForm,{labels:Object.fromEntries(['save','saving','readOnly','unavailable','saveFailed'].map(k=>[k,t(k)])),state:{available:snap.status==='ready',writable:snap.writable,dirty:!!draft,invalid:false,saving,failed},onSave:save,onDiscard:()=>{D(null);F(false)}},
      h('p',null,t('lifecycle')),
      h(Picker,{label:t('mode'),value:mode,options:[inherit,...Object.entries(modes).map(([id,label])=>({id,label}))],disabled,pick:id=>change({defaultPreset:id||null})}),
      picker('acp.mcpChannelMode','channel',['auto','unified','dual']),
      h(Picker,{label:t('piEdit'),value:effective('enhancements.fileEditBackend')??'pi',
        options:[{id:'pi',label:t('pi')},{id:'stock',label:t('stock')},{id:'external',label:t('external')}],
        disabled,pick:id=>change({'enhancements.fileEditBackend':id})}),
      ...[['prompt.identity.enabled','identity'],['acp.standardAutoDefer','disclosure']].map(([k,l])=>h('div',{key:k},h(Switch,{checked:effective(k)!==false,disabled,label:t(l),onChange:v=>change({[k]:v})}), ' ',t(l))),
      h('div',null,h(Switch,{checked:effective('compactor.interceptNativeAutoCheckpoint')===true,disabled,label:t('nativeCheckpoint'),onChange:v=>change({'compactor.interceptNativeAutoCheckpoint':v})}), ' ',t('nativeCheckpoint')),
      h('p',null,t('nativeCheckpointHelp')),
      h(Picker,{label:t('provider'),value:route(p,m),options:[inherit,...groups.flatMap(g=>g.models.map(v=>({id:route(g.id,v.id),label:(g.name||g.id)+' / '+(v.name||v.id)})))],disabled,pick:id=>{const pair=id?JSON.parse(id):[null,null];change({[pk]:pair[0],[mk]:pair[1]})}}),
      h(Picker,{label:t('fallback'),value:route(effective('compactor.fallbackProvider'),effective('compactor.fallbackModel')),options:[{id:'',label:t('fallbackAuto')},...groups.filter(g=>g.id!=='antigravity-acp').flatMap(g=>g.models.map(v=>({id:route(g.id,v.id),label:(g.name||g.id)+' / '+(v.name||v.id)})))],disabled,pick:id=>{const pair=id?JSON.parse(id):[null,null];change({'compactor.fallbackProvider':pair[0],'compactor.fallbackModel':pair[1]})}}),
      h('p',null,t('fallbackHelp')),
      h('p',null,t('noEffort')),h('p',null,t('overlays')),
      bad?h('p',{role:'alert'},t('catalogError')):null,h('p',null,t('permissions')),h(Button,{type:'button',variant:'outline',onClick:async()=>{try{const r=await openDocument();F(!r.ok)}catch{F(true)}}},t('document')),h(HostActions,{call:hostAction,t}),h('p',null,t('diagnostics')))
  }
  return {inject:['slots','locale','configForms','remote','remote.models','remote.settings'],apply(ctx){
    ctx.effect(()=>ctx.locale.register(ns,{en,zh}),'agy2dsh dictionaries')
    const hostAction=async(action)=>{
      const result=await window.fetch('/api/agy2dsh.host-actions',{method:'POST',credentials:'same-origin',
        headers:{'Content-Type':'application/json','X-Agy2dsh-Action':'1'},body:JSON.stringify({action})})
      return await result.json()
    }
    const face={hostAction,form:ctx.configForms.get('agy2dsh'),query:()=>ctx.remote.models.catalog(),watch:fn=>[ctx.remote.$on('llm/adapters-updated',fn),ctx.remote.$on('llm/models-updated',fn),ctx.on('connection/reset',fn)],openDocument:()=>ctx.remote.settings.openSettingsDocument()}
    ctx.effect(()=>ctx.configForms.whileServed(['agy2dsh'],()=>ctx.slots.inject(slot,()=>ctx.slots.register({name:slot,key:'agy2dsh',locale:ns,inject:()=>face},Page))),'agy2dsh settings')
  }}
}})
