import { z } from 'zod';
const text=(x)=>String(x||'').trim();
export async function webSearch(query,{maxResults=5}={}) {
 if(!process.env.TAVILY_API_KEY) return {available:false,provider:'tavily',notice:'Live web search is not configured. Add TAVILY_API_KEY.',results:[]};
 const controller=new AbortController(), timer=setTimeout(()=>controller.abort(),12000);
 try { const r=await fetch('https://api.tavily.com/search',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({api_key:process.env.TAVILY_API_KEY,query,search_depth:'basic',max_results:maxResults,include_answer:false}),signal:controller.signal}); if(!r.ok) throw new Error(`Search provider returned HTTP ${r.status}`); const data=await r.json(); return {available:true,provider:'tavily',results:(data.results||[]).slice(0,maxResults).map(x=>({title:x.title,url:x.url,snippet:x.content}))}; }
 finally{clearTimeout(timer);}
}
export function registerSearchTools(registry) {
 registry.register({name:'search_destinations',description:'Research destination ideas that match travel interests, timing and constraints. Return sourced suggestions.',schema:z.object({preferences:z.string().min(2),startingCity:z.string().optional(),interests:z.array(z.string()).default([]),maxResults:z.number().int().min(1).max(8).default(5)}),execute:async(a)=>({query:a.preferences,startingCity:a.startingCity,...await webSearch(`Best destinations for ${a.preferences}${a.startingCity?` from ${a.startingCity}`:''}. Interests: ${a.interests.join(', ')}`,{maxResults:a.maxResults})})});
 registry.register({name:'search_attractions',description:'Research attractions, activities, cafes and points of interest in a destination.',schema:z.object({location:z.string().min(2),interests:z.array(z.string()).default([]),query:z.string().optional(),maxResults:z.number().int().min(1).max(10).default(6)}),execute:async(a)=>({location:a.location,...await webSearch(`${a.query||'top things to do, attractions, local cafes'} in ${a.location}${a.interests.length?`, especially ${a.interests.join(', ')}`:''}`,{maxResults:a.maxResults})})});
 registry.register({name:'search_travel_information',description:'Search public transport, routes, seasonality and practical travel guidance.',schema:z.object({origin:z.string(),destination:z.string(),mode:z.string().optional(),query:z.string().optional()}),execute:async(a)=>({route:`${a.origin} to ${a.destination}`,...await webSearch(`${a.query||'public transportation route travel time'} ${a.origin} to ${a.destination}${a.mode?` by ${a.mode}`:''}`)})});
}
