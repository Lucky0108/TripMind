import React,{useEffect,useMemo,useRef,useState}from'react';
import{io}from'socket.io-client';
import{ArrowRight,ArrowUpRight,Check,Compass,LoaderCircle,MapPin,Plus,Search,Send,Sparkles,TrainFront,Wallet,Clock3,CalendarDays,Users,SlidersHorizontal,Sunrise,Sun,Sunset,ChevronLeft,Trash2}from'lucide-react';
import MapPanel from'./MapPanel.jsx';
import{clearGuestTrips,loadGuestTrips,removeGuestTrip,upsertGuestTrip}from'./guestStorage.js';

const API='/api';
const fmt=(n,c='USD')=>{try{return new Intl.NumberFormat('en-US',{style:'currency',currency:c||'USD',maximumFractionDigits:0}).format(n||0);}catch{return `${c||'USD'} ${Math.round(n||0)}`;}};
const phases={queued:'Getting ready',extracting:'Reading your brief',researching:'Researching the details',planning:'Shaping your itinerary',evaluating:'Checking the plan',completed:'Your plan is ready',failed:'Planning needs attention',running:'Shaping your itinerary'};
const normalizeEvent=(event)=>({...event,createdAt:event.createdAt||event.created_at});
const volatileGuestTokens=new Map();
const guestEntryFor=(tripId)=>loadGuestTrips().find((item)=>item.trip?.id===tripId);
const guestTokenFor=(tripId)=>volatileGuestTokens.get(tripId)||guestEntryFor(tripId)?.guestAccessToken||null;
const guestHeaders=(tripId)=>{const token=guestTokenFor(tripId);return token?{'x-guest-token':token}:{};};
async function json(url,options={}){const response=await fetch(url,{credentials:'include',...options,headers:{'content-type':'application/json',...(options.headers||{})}});const data=await response.json().catch(()=>({}));if(!response.ok){const error=new Error(data.error||'Something went wrong');error.status=response.status;throw error;}return data;}

function App(){
  const[trips,setTrips]=useState([]);
  const[user,setUser]=useState(null);
  const[authMode,setAuthMode]=useState(null);
  const[authForm,setAuthForm]=useState({email:'',password:''});
  const[authBusy,setAuthBusy]=useState(false);
  const[active,setActive]=useState(null);
  const[view,setView]=useState('home');
  const[events,setEvents]=useState([]);
  const[health,setHealth]=useState(null);
  const[prompt,setPrompt]=useState('');
  const[form,setForm]=useState({startingCity:'',destination:'',startDate:'',endDate:'',durationDays:5,travellers:2,budget:'',currency:'USD',interests:[],transport:'',accommodation:'',pace:'balanced'});
  const[interest,setInterest]=useState('');
  const[busy,setBusy]=useState(false);
  const[error,setError]=useState('');
  const[storageWarning,setStorageWarning]=useState('');
  const[localOnly,setLocalOnly]=useState(false);
  const[change,setChange]=useState('');
  const[tab,setTab]=useState('itinerary');
  const activeIdRef=useRef(null);
  const socket=useMemo(()=>io({path:'/socket.io',transports:['websocket','polling']}),[]);

  useEffect(()=>{
    let cancelled=false;
    json(`${API}/health`).then(setHealth).catch((err)=>setError(err.message));
    json(`${API}/auth/me`)
      .then((data)=>{
        if(cancelled)return;
        setUser(data.user);
        loadTrips(data.user);
      })
      .catch((err)=>setError(err.message));
    return()=>{cancelled=true;socket.disconnect();};
  },[]);
  useEffect(()=>{activeIdRef.current=active?.id||null;},[active?.id]);

  async function loadTrips(nextUser=user){
    if(!nextUser){
      setTrips(loadGuestTrips().map((item)=>item.trip).filter(Boolean));
      return;
    }
    try{
      const data=await json(`${API}/trips`);
      setTrips(data.trips);
    }catch(err){
      setError(err.message);
    }
  }

  function joinTrip(tripId){
    return new Promise((resolve)=>{
      let settled=false;
      const finish=()=>{if(settled)return;settled=true;resolve();};
      const guestAccessToken=guestTokenFor(tripId);
      socket.timeout(2000).emit('join-trip',guestAccessToken?{tripId,guestAccessToken}:tripId,()=>finish());
      setTimeout(finish,50);
    });
  }

  async function refreshTrip(tripId,{preserveBusy=false}={}){
    const stored=!user?guestEntryFor(tripId):null;
    let data;
    try{
      data=await json(`${API}/trips/${tripId}`,{headers:guestHeaders(tripId)});
    }catch(err){
      if(stored&&[403,404].includes(err.status)){
        if(activeIdRef.current===tripId){
          setActive(stored.trip);
          setEvents((stored.events||[]).map(normalizeEvent));
          setBusy(false);
          setLocalOnly(true);
          setError('');
        }
        return {trip:stored.trip,messages:stored.messages||[],events:stored.events||[],localOnly:true};
      }
      throw err;
    }
    if(!user){
      if(stored?.guestAccessToken){
        const saved=upsertGuestTrip({
          trip:data.trip,
          guestAccessToken:stored.guestAccessToken,
          messages:data.messages||stored.messages||[],
          events:data.events||[],
        });
        if(!saved)setStorageWarning('Could not update the local copy of this trip. Keep this tab open until planning finishes.');
      }
    }
    if(activeIdRef.current!==tripId)return data;
    setLocalOnly(false);
    setActive(data.trip);
    setEvents(data.events.map(normalizeEvent));
    if(['completed','failed'].includes(data.trip.status)){
      setBusy(false);
      if(data.trip.status==='failed'){
        const failure=[...data.events].reverse().find((event)=>event.type==='failure');
        if(failure?.payload?.message)setError(failure.payload.message);
      }
      loadTrips(user);
    }else if(!preserveBusy&&data.trip.status==='planning'){
      setBusy(true);
    }
    return data;
  }

  useEffect(()=>{
    if(!active?.id)return undefined;
    let cancelled=false;
    joinTrip(active.id).then(()=>{if(!cancelled)refreshTrip(active.id,{preserveBusy:busy}).catch((err)=>setError(err.message));});
    const onEvent=(event)=>{
      if(activeIdRef.current!==active.id)return;
      const next=normalizeEvent(event);
      setEvents((prev)=>[...prev,next]);
      if(['completion','failure'].includes(next.type)){
        setBusy(false);
        if(next.type==='failure'&&next.payload?.message)setError(next.payload.message);
        loadTrips(user);
        refreshTrip(active.id).catch(()=>{});
      }
    };
    socket.on('agent:event',onEvent);
    return()=>{cancelled=true;socket.off('agent:event',onEvent);socket.emit('leave-trip',active.id);};
  },[active?.id]);

  useEffect(()=>{
    if(!busy||!active?.id)return undefined;
    const timer=setInterval(()=>{refreshTrip(active.id,{preserveBusy:true}).catch(()=>{});},2500);
    return()=>clearInterval(timer);
  },[busy,active?.id]);

  function update(key,value){setForm((current)=>({...current,[key]:value}));}
  function addInterest(event){
    if((event.key==='Enter'||event.key===',')&&interest.trim()){
      event.preventDefault();
      update('interests',[...form.interests,interest.trim()]);
      setInterest('');
    }
  }

  function buildPreferences(){
    const durationDays=form.startDate&&form.endDate
      ?Math.max(1,Math.ceil((Date.parse(form.endDate)-Date.parse(form.startDate))/86400000)+1)
      :Number(form.durationDays)||5;
    const travellers=Number(form.travellers);
    const budgetValue=form.budget===''||form.budget==null?undefined:Number(form.budget);
    return {
      startingCity:form.startingCity.trim()||undefined,
      destination:form.destination.trim()||undefined,
      startDate:form.startDate||undefined,
      endDate:form.endDate||undefined,
      durationDays:Number.isFinite(durationDays)?durationDays:5,
      travellers:Number.isFinite(travellers)&&travellers>=1?travellers:1,
      budget:Number.isFinite(budgetValue)&&budgetValue>0?budgetValue:undefined,
      currency:form.currency||'USD',
      interests:form.interests,
      transport:form.transport||undefined,
      accommodation:form.accommodation||undefined,
      pace:form.pace||'balanced',
    };
  }

  async function planTrip(replan=false){
    setError('');
    setStorageWarning('');
    setBusy(true);
    try{
      if(!replan){
        if(prompt.trim().length<8)throw new Error('Tell us a little more about the trip you have in mind.');
        const data=await json(`${API}/trips`,{method:'POST',body:JSON.stringify({request:prompt.trim(),preferences:buildPreferences()})});
        if(data.guestAccessToken){
          volatileGuestTokens.set(data.trip.id,data.guestAccessToken);
          const saved=upsertGuestTrip({trip:data.trip,guestAccessToken:data.guestAccessToken,messages:[],events:[]});
          if(saved)setTrips(loadGuestTrips().map((item)=>item.trip));
          else{
            setTrips((current)=>[data.trip,...current.filter((trip)=>trip.id!==data.trip.id)]);
            setStorageWarning('Could not save a local copy of this guest trip. Keep this tab open or sign in to avoid losing access.');
          }
        }
        setActive(data.trip);
        setLocalOnly(false);
        setView('trip');
        setEvents([]);
        setTab('activity');
        await joinTrip(data.trip.id);
        await json(`${API}/trips/${data.trip.id}/plan`,{method:'POST',headers:guestHeaders(data.trip.id),body:JSON.stringify({})});
      }else{
        if(!active?.id)throw new Error('Choose a trip to update.');
        if(localOnly)throw new Error('This server copy has expired, so replanning is unavailable.');
        await joinTrip(active.id);
        await json(`${API}/trips/${active.id}/plan`,{method:'POST',headers:guestHeaders(active.id),body:JSON.stringify({message:change.trim()})});
        setChange('');
        setTab('activity');
      }
    }catch(err){
      setError(err.message);
      setBusy(false);
    }
  }

  async function openTrip(trip){
    setError('');
    setLocalOnly(false);
    setActive(trip);
    setView('trip');
    setTab(trip.status==='planning'?'activity':'itinerary');
    setBusy(trip.status==='planning');
  }

  async function deleteTrip(trip){
    if(!trip?.id||(trip.status==='planning'&&!localOnly))return;
    if(!window.confirm('Delete this trip? This cannot be undone.'))return;
    setError('');
    try{
      const response=await fetch(`${API}/trips/${trip.id}`,{method:'DELETE',credentials:'include',headers:guestHeaders(trip.id)});
      if(response.status===409)throw new Error('Cannot delete a trip while planning is in progress.');
      const removableGuestResponse=!user&&[401,403,404].includes(response.status);
      if(!response.ok&&response.status!==204&&response.status!==404&&!removableGuestResponse){
        const data=await response.json().catch(()=>({}));
        throw new Error(data.error||'Could not delete this trip.');
      }
      if(activeIdRef.current===trip.id){
        socket.emit('leave-trip',trip.id);
        setActive(null);
        setEvents([]);
        setView('home');
        setBusy(false);
        setLocalOnly(false);
      }
      volatileGuestTokens.delete(trip.id);
      if(!removeGuestTrip(trip.id))setStorageWarning('This trip could not be removed from local storage. Check your browser storage settings.');
      await loadTrips(user);
    }catch(err){
      setError(err.message);
    }
  }

  async function authenticate(event){
    event.preventDefault();
    setError('');
    setAuthBusy(true);
    let nextUser=null;
    try{
      const data=await json(`${API}/auth/${authMode==='signup'?'register':'login'}`,{
        method:'POST',
        body:JSON.stringify(authForm),
      });
      nextUser=data.user;
      setUser(nextUser);
      socket.disconnect().connect();
      setAuthMode(null);
      setAuthForm({email:'',password:''});
      setActive(null);
      setEvents([]);
      setView('home');
      setBusy(false);
      const guestTrips=loadGuestTrips();
      if(guestTrips.length&&window.confirm('Save guest trips to my account?')){
        const result=await json(`${API}/trips/claim`,{
          method:'POST',
          body:JSON.stringify({
            trips:guestTrips.map((item)=>({
              id:item.trip.id,
              guestAccessToken:item.guestAccessToken,
            })),
          }),
        });
        clearGuestTrips(result.claimed);
      }
      await loadTrips(nextUser);
    }catch(err){
      setError(err.message);
      if(nextUser)await loadTrips(nextUser);
    }finally{
      setAuthBusy(false);
    }
  }

  async function logout(){
    setError('');
    try{
      await json(`${API}/auth/logout`,{method:'POST',body:JSON.stringify({})});
      setUser(null);
      socket.disconnect().connect();
      setActive(null);
      setEvents([]);
      setView('home');
      setBusy(false);
      await loadTrips(null);
    }catch(err){
      setError(err.message);
    }
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <button className="brand" onClick={()=>{setActive(null);setView('home');setBusy(false);}}>
        <span className="brand-mark"><Compass size={19}/></span><span>tripmind</span>
      </button>
      <div className="side-label">YOUR JOURNEYS</div>
      {!user&&<p className="guest-banner">Trips stay on this device until you save them to an account.</p>}
      <button className={`new-trip ${view==='home'?'selected':''}`} onClick={()=>{setActive(null);setView('home');setBusy(false);}}>
        <Plus size={16}/> Plan a new trip <span className="shortcut">⌘ N</span>
      </button>
      <div className="trip-list">
        {trips.map((trip)=>(
          <div key={trip.id} className={`trip-link-row ${active?.id===trip.id?'active':''}`}>
            <button className={`trip-link ${active?.id===trip.id?'active':''}`} onClick={()=>openTrip(trip)}>
              <span className={`trip-status ${trip.status}`}/>
              <span className="trip-link-name">{trip.title||'Untitled journey'}</span>
              <ArrowUpRight size={13}/>
            </button>
            <button
              type="button"
              className="trip-delete"
              disabled={trip.status==='planning'&&!(localOnly&&active?.id===trip.id)}
              aria-label={`Delete ${trip.title||'trip'}`}
              onClick={(event)=>{
                event.stopPropagation();
                deleteTrip(trip);
              }}
            >
              <Trash2 size={13}/>
            </button>
          </div>
        ))}
      </div>
      <div className="sidebar-bottom">
        <div className="side-note"><span className="note-spark"><Sparkles size={14}/></span><p>Thoughtful journeys begin with a little curiosity.</p></div>
        {user?<div className="profile-row">
          <div className="avatar">{user.email[0].toUpperCase()}</div>
          <div className="profile-copy"><b>{user.email}</b><small>Personal workspace</small></div>
          <button className="auth-link" type="button" onClick={logout}>Log out</button>
        </div>:<>
          <div className="auth-actions">
            <button type="button" onClick={()=>setAuthMode(authMode==='login'?null:'login')}>Log in</button>
            <button type="button" onClick={()=>setAuthMode(authMode==='signup'?null:'signup')}>Sign up</button>
          </div>
          {authMode&&<form className="auth-panel" onSubmit={authenticate}>
            <div className="auth-heading">{authMode==='signup'?'Create an account':'Welcome back'}</div>
            <label>Email<input type="email" required autoComplete="email" value={authForm.email} onChange={(event)=>setAuthForm((current)=>({...current,email:event.target.value}))}/></label>
            <label>Password<input type="password" required minLength="8" autoComplete={authMode==='signup'?'new-password':'current-password'} value={authForm.password} onChange={(event)=>setAuthForm((current)=>({...current,password:event.target.value}))}/></label>
            <button className="auth-submit" disabled={authBusy}>{authBusy?'One moment…':authMode==='signup'?'Sign up':'Log in'}</button>
            {error&&<div className="auth-error">{error}</div>}
          </form>}
        </>}
      </div>
    </aside>
    <main className="main-area">{view==='home'?<>
      <header className="topbar">
        <div className="crumb">WORKSPACE <span>/</span> PLAN A JOURNEY</div>
        <div className="top-actions">
          <span className={`connection ${health?.aiConfigured?'ready':''}`}><i/>{health?.aiConfigured?'AI agent ready':'Connect AI to plan'}</span>
          <button className="round-btn" onClick={()=>document.querySelector('.brief-input')?.focus()} aria-label="Focus trip brief"><Search size={16}/></button>
          <div className="avatar small">{user?.email?.[0]?.toUpperCase()||'G'}</div>
        </div>
      </header>
      <div className="home-content">
        <div className="eyebrow"><span/> THE WORLD, MORE THOUGHTFULLY</div>
        <div className="hero-head"><h1>Somewhere<br/><em>good</em> is calling.</h1><p>Tell us what you’re dreaming of.<br/>We’ll take it from there.</p></div>
        <div className="hero-photo">
          <img src="https://images.unsplash.com/photo-1476514525535-07fb3b4ae5f1?auto=format&fit=crop&w=1800&q=85" alt="Lake Braies in the Dolomites"/>
          <div className="photo-shade"/>
          <div className="photo-caption"><span>01 — THE ALPINE COLLECTION</span><span>Lake Braies, Dolomites · 46°42′N 12°05′E</span></div>
          <div className="photo-stamp">A slower<br/><i>kind of</i><br/>wonder.</div>
        </div>
        <div className="planner-layout">
          <section className="brief-panel">
            <div className="section-heading"><span className="section-no">01</span><div><h2>Start with a feeling</h2><p>The more you share, the more it feels like yours.</p></div></div>
            <label className="field-label">YOUR TRIP, IN YOUR WORDS</label>
            <textarea className="brief-input" placeholder="A week somewhere warm in October. My partner and I love long lunches, little coastal walks, and places that feel like a secret…" value={prompt} onChange={(event)=>setPrompt(event.target.value)} rows="4"/>
            <div className="quick-prompts">{['A quiet week by the sea','Culture & slow mornings','A little adventure'].map((item)=><button key={item} onClick={()=>setPrompt(`${item} — `)}>{item}<ArrowUpRight size={12}/></button>)}</div>
            <div className="section-heading detail-heading"><span className="section-no">02</span><div><h2>The little details</h2><p>We’ll keep these in mind as we plan.</p></div></div>
            <div className="form-grid">
              <label><span><MapPin size={13}/> STARTING FROM</span><input placeholder="e.g. New York" value={form.startingCity} onChange={(event)=>update('startingCity',event.target.value)}/></label>
              <label><span><Compass size={13}/> DESTINATION, IF YOU KNOW</span><input placeholder="Open to ideas" value={form.destination} onChange={(event)=>update('destination',event.target.value)}/></label>
              <label><span><CalendarDays size={13}/> ARRIVAL</span><input type="date" value={form.startDate} onChange={(event)=>update('startDate',event.target.value)}/></label>
              <label><span><CalendarDays size={13}/> DEPARTURE</span><input type="date" value={form.endDate} onChange={(event)=>update('endDate',event.target.value)}/></label>
              <label><span><Users size={13}/> TRAVELLERS</span><input type="number" min="1" max="20" value={form.travellers} onChange={(event)=>update('travellers',event.target.value)}/></label>
              <label><span><Wallet size={13}/> TOTAL BUDGET</span><div className="budget-input"><input type="number" min="1" placeholder="Flexible" value={form.budget} onChange={(event)=>update('budget',event.target.value)}/><select value={form.currency} onChange={(event)=>update('currency',event.target.value)}><option>USD</option><option>EUR</option><option>GBP</option><option>INR</option><option>JPY</option></select></div></label>
              <label><span><TrainFront size={13}/> GETTING AROUND</span><select value={form.transport} onChange={(event)=>update('transport',event.target.value)}><option value="">No preference</option><option>Train</option><option>Bus</option><option>Car</option><option>Flight</option><option>Walking & transit</option></select></label>
              <label><span><SlidersHorizontal size={13}/> TRAVEL PACE</span><select value={form.pace} onChange={(event)=>update('pace',event.target.value)}><option value="relaxed">Unhurried</option><option value="balanced">A little of everything</option><option value="packed">Make the most of it</option></select></label>
            </div>
            <label className="field-label interests-label">THINGS YOU LOVE</label>
            <div className="interest-box">
              {form.interests.map((item)=><button className="interest-chip" key={item} onClick={()=>update('interests',form.interests.filter((value)=>value!==item))}>{item} ×</button>)}
              <input placeholder="Food, art, hikes… press enter" value={interest} onChange={(event)=>setInterest(event.target.value)} onKeyDown={addInterest}/>
            </div>
            <div className="create-row">
              <div className="privacy"><span>✦</span> Your preferences stay yours.</div>
              <button className="plan-btn" disabled={busy} onClick={()=>planTrip(false)}>{busy?<><LoaderCircle className="spin" size={16}/> Getting started</>:<>Find my somewhere <ArrowRight size={16}/></>}</button>
            </div>
            {storageWarning&&<div className="error-box">{storageWarning}</div>}
            {error&&<div className="error-box">{error}{!health?.aiConfigured&&<span> Add <code>OPENAI_API_KEY</code> and restart the server.</span>}</div>}
          </section>
          <aside className="inspiration">
            <div className="inspire-top"><span>THE ART OF GOING</span><ArrowUpRight size={15}/></div>
            <div className="quote-mark">“</div>
            <blockquote>We travel not to escape life, but for life not to escape us.</blockquote>
            <div className="quote-by"><span/> Robyn Yong</div>
            <div className="inspire-image"><img src="https://images.unsplash.com/photo-1497250681960-ef046c08a56e?auto=format&fit=crop&w=700&q=80" alt="Fern leaves"/><span>A NOTE TO SELF · TAKE THE LONG WAY</span></div>
          </aside>
        </div>
      </div>
    </>:<TripView trip={active} events={events} busy={busy} tab={tab} setTab={setTab} change={change} setChange={setChange} replan={()=>planTrip(true)} error={error} storageWarning={storageWarning} localOnly={localOnly} user={user} health={health} onBack={()=>{setView('home');setActive(null);setBusy(false);setLocalOnly(false);}} onDelete={()=>deleteTrip(active)}/>}</main>
  </div>;
}

function TripView({trip,events,busy,tab,setTab,change,setChange,replan,error,storageWarning,localOnly,user,health,onBack,onDelete}){
  const itinerary=trip?.itinerary;
  const latest=events.at(-1);
  const stage=latest?.payload?.stage||latest?.payload?.state?.state||trip?.status||'queued';
  const currency=trip?.budget?.currency||trip?.preferences?.currency||'USD';
  const days=Array.isArray(itinerary?.days)?itinerary.days:[];
  const toolEvents=events.filter((event)=>['tool_start','tool_result','tool_error','evaluation','completion','failure','stage'].includes(event.type));
  return <>
    <header className="topbar">
      <button className="back-btn" onClick={onBack}><ChevronLeft size={16}/></button>
      <div className="crumb">YOUR JOURNEYS <span>/</span> {trip?.title?.toUpperCase()}</div>
      <div className="top-actions">
        <span className={`status-pill ${trip?.status}`}><i/>{busy?phases[stage]||'Planning':phases[trip?.status]||trip?.status}</span>
        <button
          type="button"
          className="text-btn danger"
          disabled={(trip?.status==='planning'&&!localOnly)||busy}
          onClick={onDelete}
        >
          Delete trip
        </button>
        <div className="avatar small">{user?.email?.[0]?.toUpperCase()||'G'}</div>
      </div>
    </header>
    <div className="trip-content">
      {localOnly&&<div className="error-box">The server copy of this guest trip has expired. You are viewing the local snapshot; replanning is unavailable.</div>}
      {storageWarning&&<div className="error-box">{storageWarning}</div>}
      <div className="trip-overline"><span>YOUR JOURNEY, IN THE MAKING</span><span className="trip-id">TRIP No. {trip?.id?.slice(0,6).toUpperCase()}</span></div>
      <h1 className="trip-title">{itinerary?.title||trip?.title||'A journey taking shape'}</h1>
      <p className="trip-summary">{itinerary?.summary||trip?.request}</p>
      <div className="trip-meta">
        {trip?.preferences?.startingCity&&<span><MapPin size={14}/>{trip.preferences.startingCity}{trip.preferences.destination?` → ${trip.preferences.destination}`:''}</span>}
        <span><Users size={14}/>{trip?.preferences?.travellers||1} travellers</span>
        {days.length>0&&<span><CalendarDays size={14}/>{days.length} days</span>}
      </div>
      <div className="tab-row">
        <button className={tab==='itinerary'?'active':''} onClick={()=>setTab('itinerary')}>The itinerary</button>
        <button className={tab==='activity'?'active':''} onClick={()=>setTab('activity')}>Agent activity <span className="event-count">{events.length}</span></button>
      </div>
      <div className="trip-columns">
        <section className="itinerary-column">
          {tab==='itinerary'?<>
            {!itinerary&&<div className="planning-state">
              <div className="orb"><Compass size={25}/></div>
              <h2>{busy?'Finding the shape of your trip…':trip?.status==='failed'?'Planning needs another try':'Your plan is still taking shape'}</h2>
              <p>{busy?'Your agent is researching, comparing and fitting the pieces together. Follow its work in Agent activity.':trip?.status==='failed'?'Open Agent activity for the error, then ask for an update to try again.':'When a plan is ready, it will appear here.'}</p>
              {busy&&<div className="stage-track">{['Brief','Research','Itinerary','Review'].map((label,index)=><span className={index<(events.length?2:1)?'done':''} key={label}><i/>{label}</span>)}</div>}
              {error&&<div className="error-box">{error}</div>}
              {!health?.aiConfigured&&<div className="error-box">AI planning requires a server-side <code>OPENAI_API_KEY</code>.</div>}
            </div>}
            {itinerary&&<div className="day-stack">{days.map((day,index)=><DayCard day={day} index={index} currency={currency} key={`${day.date}-${index}`}/>)}</div>}
          </>:<div className="activity-list">
            <div className="activity-intro"><span className="activity-pulse"><i/></span><div><b>{busy?'Your agent is at work':'Planning record'}</b><p>Every step below comes from the live agent run.</p></div></div>
            {toolEvents.length===0&&<p className="empty-activity">Agent activity will appear here when planning begins.</p>}
            {toolEvents.map((event,index)=><ActivityItem e={event} key={`${event.id||event.createdAt||index}-${index}`}/>)}
          </div>}
        </section>
        <aside className="trip-rail">
          <div className="rail-card budget-card">
            <div className="rail-heading"><span>THE NUMBERS, ROUGHLY</span><Wallet size={16}/></div>
            <p className="budget-note">Planning estimates · never live fares</p>
            {trip?.budget?<>
              <div className="budget-total">{fmt(trip.budget.total,currency)}</div>
              <div className="per-person">{fmt(trip.budget.perPerson,currency)} <span>per person</span></div>
              <div className="budget-lines">{[['Getting there',trip.budget.transport],['A place to stay',trip.budget.accommodation],['Eating well',trip.budget.food],['Things to do',trip.budget.activities],['A little extra',trip.budget.contingency]].map(([label,value])=><div key={label}><span>{label}</span><b>{fmt(value,currency)}</b></div>)}</div>
              {trip.budget.userBudget&&<div className={`budget-compare ${trip.budget.total>trip.budget.userBudget?'over':''}`}><span>Your budget</span><b>{fmt(trip.budget.userBudget,currency)}</b></div>}
            </>:<div className="budget-empty">Cost estimates will take shape alongside your plan.</div>}
            <div className="estimate-foot"><i/> Estimated, not confirmed. Verify before booking.</div>
          </div>
          <div className="rail-card route-card"><div className="rail-heading"><span>THE ROUTE</span><MapPin size={16}/></div><MapPanel itinerary={itinerary}/></div>
          <div className="rail-card replan-card">
            <div className="rail-heading"><span>A SMALL CHANGE?</span><Sparkles size={15}/></div>
            <p>Ask your agent to adjust the plan. It will keep what still works.</p>
            <textarea placeholder="Less driving, more time by the water…" value={change} onChange={(event)=>setChange(event.target.value)} rows="3"/>
            <button className="replan-btn" disabled={localOnly||busy||!change.trim()} onClick={replan}>{busy?<LoaderCircle className="spin" size={15}/>:<Send size={14}/>} {trip?.status==='failed'?'Try planning again':'Update this trip'}</button>
            {error&&<div className="error-box">{error}</div>}
          </div>
          <div className="source-note"><span>✳</span><p>Research is sourced where possible. Prices and travel times are planning estimates unless explicitly cited.</p></div>
        </aside>
      </div>
    </div>
  </>;
}

function DayCard({day,index,currency}){
  const slots=[['morning',Sunrise,'A SLOW START'],['afternoon',Sun,'THE MIDDLE OF THE DAY'],['evening',Sunset,'AS THE LIGHT CHANGES']];
  return <article className="day-card">
    <div className="day-header">
      <div className="day-num">{String(index+1).padStart(2,'0')}</div>
      <div><span className="day-kicker">DAY {String(index+1).padStart(2,'0')} {day.date&&`· ${day.date}`}</span><h2>{day.location}</h2></div>
      <div className="day-pin"><MapPin size={15}/></div>
    </div>
    <div className="day-activities">{slots.map(([key,Icon,label])=>{
      const activity=day[key];
      return <div className={`activity-slot ${activity?'':'empty'}`} key={key}>
        <div className="slot-icon"><Icon size={15}/></div>
        <div className="slot-content">
          <span className="slot-label">{label}</span>
          {activity?<>
            <h3>{activity.title}</h3>
            <p>{activity.description}</p>
            <div className="activity-meta">
              <span><Clock3 size={12}/>{activity.durationHours}h</span>
              {activity.travelMinutes!=null&&<span><TrainFront size={12}/>{activity.travelMinutes} min</span>}
              <span className="activity-cost">~ {fmt(activity.estimatedCost,currency)}</span>
            </div>
            {activity.practicalNotes&&<div className="practical-note">{activity.practicalNotes}</div>}
            {activity.sources?.length>0&&<div className="sources">{activity.sources.map((source,sourceIndex)=><a key={sourceIndex} href={source.url} target="_blank" rel="noreferrer">{source.title||'Source'} ↗</a>)}</div>}
          </>:<span className="open-time">A little room to wander</span>}
        </div>
      </div>;
    })}</div>
    {day.notes&&<div className="day-note"><Sparkles size={13}/>{day.notes}</div>}
  </article>;
}

function ActivityItem({e}){
  const payload=e.payload||{};
  const name=String(payload.name||payload.stage||payload.status||e.type||'event');
  return <div className={`event-item ${e.type}`}>
    <div className="event-marker">{e.type==='tool_result'?<Check size={13}/>:e.type==='failure'?<span>!</span>:<Sparkles size={13}/>}</div>
    <div className="event-body">
      <div className="event-head"><b>{name.replaceAll('_',' ')}</b><time>{e.createdAt?new Date(e.createdAt).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'}):'now'}</time></div>
      {payload.message&&<p>{payload.message}</p>}
      {payload.args&&<details><summary>Tool input</summary><pre>{JSON.stringify(payload.args,null,2)}</pre></details>}
      {payload.result&&<details><summary>Tool result</summary><pre>{JSON.stringify(payload.result,null,2)}</pre></details>}
      {payload.error&&<p className="event-error">{payload.error}</p>}
      {payload.deterministicBudget&&<p>Estimated trip total: {fmt(payload.deterministicBudget.total,payload.deterministicBudget.currency)} · {payload.result?.passed?'constraints look good':'review requested'}</p>}
    </div>
  </div>;
}

export default App;
