// Official DSH browser module ABI (0.2.3-alpha.3). No bundled React, CSS or renderer.
window.__ModuleLoader__.load({id:'agy2dsh',factory(require) {
  const R=require('react'), h=R.createElement
  const {SettingsForm,Switch,Button,Menu}=require('@deepseek-ai/dsh-client-ui-primitives/client')
  const ns='settings.agy2dsh', slot='plugins.bundle.config'
  const en={overlays:'Pi edit: generate the stock-edit overlay with scripts/generate-presets.mjs <dsh-web-app-dir> --stock-edit-overlay and apply it to the profile. Standard defaults to native lazy disclosure for secondary stock tools. Explicit per-tool deferLoading takes priority.',noEffort:'DSH alpha.3’s summary engine does not accept a separate reasoning level.',document:'Open host DSH configuration',title:'Antigravity adapter',mode:'Adapter fallback preset',provider:'Summary model',effort:'Summary reasoning effort',channel:'MCP channel',identity:'Gemini default identity',disclosure:'Standard progressive disclosure',pi:'Pi batch edit',inherit:'Inherit',save:'Save',saving:'Saving…',readOnly:'Read-only deployment',unavailable:'Plugin unavailable',saveFailed:'Settings changed or could not be saved. Reopen before retrying.',lifecycle:'Identity and Standard disclosure: next invocation. Transport: new ACP host. Summary model (Native and Preview) and preset composition: reload the profile. DSH Native uses its scoped engine. Explicit DSH session choices take priority.',diagnostics:'For the installed CLI path, version, authentication and MCP diagnostics, run agy2dsh check on the host. To sign in explicitly, run agy acp --login in the host terminal. No credentials are shared here.',permissions:'Use the session’s standard DSH permissions control. /compact uses the session compactor.',catalogError:'Model directory unavailable; no fabricated model choices are shown.'}
  const zh={overlays:'Pi edit：在宿主运行 scripts/generate-presets.mjs <dsh-web-app-dir> --stock-edit-overlay 生成原版编辑工具覆盖层并应用至配置。Standard 默认渐进披露上游次要工具，工具显式 deferLoading 优先。',noEffort:'DSH alpha.3 的压缩器不接受独立推理强度。',document:'打开宿主 DSH 配置文件',title:'Antigravity 适配器',mode:'适配器回退模式',provider:'压缩模型',effort:'压缩推理强度',channel:'MCP 通道',identity:'Gemini 默认身份',disclosure:'Standard 渐进披露',pi:'Pi 批量编辑',inherit:'继承',save:'保存',saving:'保存中…',readOnly:'部署为只读',unavailable:'插件不可用',saveFailed:'设置已变更或保存失败，请重新打开。',lifecycle:'身份和 Standard 披露下次调用生效；通道在新 ACP 宿主生效。Native 与 Preview 压缩模型、Preset 组件调整需重载配置。DSH Native 使用自身作用域压缩器，DSH 显式会话选择优先。',diagnostics:'在宿主终端运行 agy2dsh check 查看 CLI 路径、版本、认证及 MCP 诊断。需登录时主动运行 agy acp --login。本页不接触凭证。',permissions:'使用会话内的 DSH 原生权限控件；/compact 调用当前会话压缩器。',catalogError:'无法读取模型目录，不显示猜测的模型选项。'}
  const path=(obj,key)=>key.split('.').reduce((a,k)=>a?.[k],obj)
  function Picker({label,value,options,pick,disabled}) {
    const [open,setOpen]=R.useState(false)
    return h(Menu,{portal:true,align:'start',open,onClose:()=>setOpen(false),items:options,selectedId:value,onSelect:id=>{setOpen(false);pick(id)},anchor:h(Button,{type:'button',variant:'outline',disabled,'aria-haspopup':'menu','aria-expanded':open,onClick:()=>setOpen(!open)},label+': '+(options.find(o=>o.id===value)?.label??value))})
  }
  function Page({form,query,watch,openDocument,t}) {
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
    return h(SettingsForm,{labels:Object.fromEntries(['save','saving','readOnly','unavailable','saveFailed'].map(k=>[k,t(k)])),state:{available:snap.status==='ready',writable:snap.writable,dirty:!!draft,invalid:false,saving,failed},onSave:save,onDiscard:()=>{D(null);F(false)}},
      h('p',null,t('lifecycle')),
      picker('defaultPreset','mode',['agy-native','standard','ptc','minimal','cordis','agy-optimized-preview']),
      picker('acp.mcpChannelMode','channel',['auto','unified','dual']),
      ...[['prompt.identity.enabled','identity'],['acp.standardAutoDefer','disclosure']].map(([k,l])=>h('div',{key:k},h(Switch,{checked:effective(k)!==false,disabled,label:t(l),onChange:v=>change({[k]:v})}), ' ',t(l))),
      h(Picker,{label:t('provider'),value:route(p,m),options:[inherit,...groups.flatMap(g=>g.models.map(v=>({id:route(g.id,v.id),label:(g.name||g.id)+' / '+(v.name||v.id)})))],disabled,pick:id=>{const pair=id?JSON.parse(id):[null,null];change({[pk]:pair[0],[mk]:pair[1]})}}),
      h('p',null,t('noEffort')),h('p',null,t('overlays')),
      bad?h('p',{role:'alert'},t('catalogError')):null,h('p',null,t('permissions')),h(Button,{type:'button',variant:'outline',onClick:async()=>{try{const r=await openDocument();F(!r.ok)}catch{F(true)}}},t('document')),h('p',null,t('diagnostics')))
  }
  return {inject:['slots','locale','configForms','remote','remote.session'],apply(ctx){
    ctx.effect(()=>ctx.locale.register(ns,{en,zh}),'agy2dsh dictionaries')
    const face={form:ctx.configForms.get('agy2dsh'),query:()=>ctx.remote.session.modelCatalog(),watch:fn=>[ctx.remote.$on('llm/adapters-updated',fn),ctx.remote.$on('llm/models-updated',fn),ctx.on('connection/reset',fn)],openDocument:()=>ctx.remote.settings.openSettingsDocument()}
    ctx.effect(()=>ctx.configForms.whileServed(['agy2dsh'],()=>ctx.slots.inject(slot,()=>ctx.slots.register({name:slot,key:'agy2dsh',locale:ns,inject:()=>face},Page))),'agy2dsh settings')
  }}
}})
