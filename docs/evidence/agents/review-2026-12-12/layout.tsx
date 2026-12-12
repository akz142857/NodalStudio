import React from "react"
import {createRoot} from 'react-dom/client'
import {flushSync} from 'react-dom'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {I18nProvider,useI18n} from './src/i18n'
import {ProjectPipelineOverview} from './src/components/agents/ProjectPipelineOverview'
import {PipelineDetail, PipelineRequirements} from './src/components/agents/PipelineDetail'
import './src/styles.css'
import './src/components/agents/pipeline-detail.css'
import './src/components/agents/agents-workspace.css'
import './src/components/agents/pipeline-monitor.css'
const client = new QueryClient()
const runs=['running','awaiting_approval','completed','completed','failed'].map((state,i)=>({
  id:String(i),planId:'p',planVersion:1,stepId:'step'+i,engine:['codex','claude_code','antigravity','codex','opencode'][i],writes:true,state,startedAtMs:1,
  resultJson:JSON.stringify({hasConversation:true,usage:{totalTokens:['0','0','190','654442','18446744073709551615'][i]}})
}))
const noop=()=>{}
function Preview({language}){
  const value=useI18n(language)
  const tasks=[{id:'t',title:'很长的项目路径/CartDemo/'+ '订单'.repeat(40)}]
  const submissions=new Map([['t',{submission:{planId:'p',taskId:'t',planVersion:1},runs}]])
  return <QueryClientProvider client={client}><I18nProvider value={value}><div className="agents-pipeline-page"><div className="agents-pipeline-content">
    <ProjectPipelineOverview projectPath="/" repoKey="r" tasks={tasks} submissions={submissions} allRuns={runs} engine="" status="" onFilter={noop} onOpenTask={noop} onOpenChanges={noop} onOpenConversation={noop} />
  </div>
    <section className="pipeline-task-detail"><div className="pipeline-detail-layout">
      <PipelineDetail scope="test" runs={runs} allRuns={runs} history={[]} evidence={null}
        renderRun={()=><p>{tasks[0].title}</p>} titleOf={()=>tasks[0].title} />
      <PipelineRequirements task={{...tasks[0],goal:tasks[0].title,acceptanceCriteria:"one。two。"}} path={tasks[0].title} evidence={null}/>
    </div></section>
    </div></I18nProvider></QueryClientProvider>
}
const el=document.querySelector('#root'), app=createRoot(el)
const issues=[]
let count=0
for(const language of ['en','zhCn']){
  flushSync(()=>app.render(<Preview language={language}/>))
  for(const width of [320,375,469,470,471,535,536,537,549,550,551,649,650,651,809,810,811,889,890,891,1200]){
    for(const zoom of [1,2]){
      count++
      el.style.width=width+'px'
      el.style.zoom=zoom
      const page=document.querySelector('.agents-pipeline-page')
      const rect=page.getBoundingClientRect()
      const alerts=[]
      const detail=page.querySelector('.pipeline-detail-layout')
      const columns=getComputedStyle(detail).gridTemplateColumns.split(' ').length
      if(columns!==(width>=890 ? 2 : 1))alerts.push('detail columns')
      const tab=page.querySelector('[role=tab]')
      tab.focus({preventScroll:true})
      if(document.activeElement!==tab)alerts.push('tab focus')
      if(page.scrollWidth>page.clientWidth+1) alerts.push('scroll '+(page.scrollWidth-page.clientWidth))
      if(!document.querySelector('.pipeline-worker-list li:first-child [data-state=awaiting_approval]'))alerts.push('order')
      if(width<810 && document.querySelector('.pipeline-usage').getBoundingClientRect().top<document.querySelector('.pipeline-workers').getBoundingClientRect().bottom) alerts.push('priority')
      for(const item of page.querySelectorAll('button,select,.pipeline-usage li strong,.pipeline-usage li span,.pipeline-worker-state')){
        const r=item.getBoundingClientRect()
        if(r.right>rect.right+1 || r.left<rect.left-1 || r.width<1 || (item.matches(".pipeline-usage li span") && r.width<45*zoom))alerts.push(item.className || item.tagName)
      }
      if(alerts.length)issues.push([language,width,zoom,...new Set(alerts)])
    }
  }
}
document.title=JSON.stringify({count,issues})
