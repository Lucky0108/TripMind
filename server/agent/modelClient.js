import OpenAI from 'openai';
export function createModelClient() {
 if(!process.env.OPENAI_API_KEY) return { ready:false, async complete(){ throw new Error('AI planning is unavailable. Add OPENAI_API_KEY to the server environment.'); } };
 const client=new OpenAI({apiKey:process.env.OPENAI_API_KEY,timeout:45000,maxRetries:1});
 return {ready:true, async complete({messages,tools}) { return client.chat.completions.create({model:process.env.OPENAI_MODEL||'gpt-4o-mini',messages,tools,tool_choice:'auto',temperature:0.35}); }};
}
